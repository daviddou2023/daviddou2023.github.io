# 阶段六：实现Redis进度和SSE-261212

## 阶段六：实现Redis进度和SSE

阶段六要把当前读取内存中的已有事件，改成从redis持续读取任务进度，通过SSE推给当前任务的所有者。

这一阶段先完成进度通道、权限校验和断线续传，后续再加入真实agent节点的进度。

---

### 6.1 新增目录结构

```Python
D:\Yaner\langgraph_creatorAssis\
├── review-gateway\
│   ├── app\
│   │   ├── schemas.py                 # 修改：增加 Worker 接收事件类型
│   │   ├── progress.py                # 新增：Redis Stream 事件写入、事件解析
│   │   ├── dependencies.py            # 修改：增加 SSE 专用的短生命周期鉴权依赖
│   │   └── routers\
│   │       └── tasks.py               # 修改：替换原来的内存 SSE 实现
│   │
│   ├── worker\
│   │   └── tasks.py                   # 修改：Worker 收到任务后发布进度事件
│   │
│   ├── scripts\
│   │   └── publish_demo_progress.py   # 新增：手动发布演示进度，便于独立测试 SSE
│   │
│   ├── tests\
│   │   └── test_progress_stream.py    # 新增：验证事件写入和断线续传
│   │
│   └── docs\
│       └── task-contract.md          # 修改：补充 SSE 事件、认证和续传约定
│
└── integration\
    └── docker-compose.yml            # 当前已有 Redis，本阶段一般不用修改
```

本阶段没有新增数据库字段，**不需要生成 Alembic 迁移**。

先规划一下本阶段有哪些需要存储的数据，数据分别要存在哪里：

|数据|保存类型|用途|
|---|---|---|
|任务状态 status|postgresql|持久保存任务生命周期|
|当前阶段 current_step|postgresql|查询任务时获取最新阶段|
|最终报告、错误|postgresql|持久保存分析结果|
|连续进度时间|Redis stream|SSE 实时推送、断线后补读|

后续真正开始规划时：

```Plain Text
Worker 更新 PostgreSQL：
status = RUNNING
current_step = planning

Worker 写 Redis：
step_changed：正在制定分析计划
```

数据库保存最新状态，stream保存一串事件

使用 redis stream而不使用redis pub/sub，是因为普通的 pub/sub 只能收到订阅后的消息，用户刷新网页或者短暂断网时，期间的消息可能错过。

而redis stream可以暂存事件，比如：

```Plain Text
1760000000000-0  Worker 已接收任务
1760000000100-0  正在制定计划
1760000000200-0  正在采集数据
```

前端重连时候携带` Last-Event-ID`，后端就从这个ID之后继续读取，当然这里的续传只能覆盖redis仍然保留的历史，超出历史范围的无法续传。

本阶段的重点是SSE接口的设计，SSE接口需要满足以下特性：

- 没有合法的JWT返回401

- 任务不存在或者属于其他用户返回404

- 支持Last-Event-ID断点续传

- 空闲时发送心跳

- 客户端断开后释放redis连接

### 6.2 修改 `app/schemas.py`

在现有 `EventType` 中增加一个事件：

```Python
# 定义SSE实时事件的类型
class EventType(str, Enum):
    TASK_ACCEPTED = "task_accepted" # API已创建任务、写库
    WORKER_RECEIVED = "worker_received" # Worker进程收到了这条消息
    STEP_CHANGED = "step_changed"  # 执行推进到某一步
    COMPLETED = "completed" # 任务成功完成
    FAILED = "failed" # 任务失败
```

`WORKER_RECEIVED` 只表示 Worker 收到消息，**不能据此宣称 Agent 已开始规划或已经完成报告**。

### 6.3 新增 `app/progress.py`

这个文件是 SSE实时进度的事件存储层——把任务进度事件写入 redis stream，供SSE接口读取/续传。它只负责事件存储，不碰任务状态数据库。

```Python
import json
import os
from datetime import datetime, timezone
from uuid import UUID

from redis import Redis

from app.schemas import CurrentStep, EventType, TaskEvent

STREAM_TTL_SECONDS = 24 * 60 * 60
STREAM_MAX_LENGTH = 1000 # 每个stream最多1000条

# 独立的redis地址
def get_progress_redis_url() -> str:
    return os.environ["PROGRESS_REDIS_URL"]

# 每个任务一条 stream
def task_stream_key(task_id: UUID | str) -> str:
    return f"creator:task:{task_id}:events"

# 写入事件
def publish_task_event(
    task_id: UUID | str,
    event_type: EventType,
    message: str,
    step: CurrentStep | None = None,
) -> str:
    """写入事件，返回 Redis 自动生成的 Stream ID。"""
    payload = {
        "task_id": str(task_id),
        "type": event_type.value, # 事件类型
        "step": step.value if step is not None else None,
        "message": message, # 人类可读消息
        "occurred_at": datetime.now(timezone.utc).isoformat(),
    }

    # 连接 redis：短超时
    with Redis.from_url(
        get_progress_redis_url(),
        decode_responses=True, # 读回字符串
        socket_connect_timeout=3,
        socket_timeout=3,
    ) as client:
        # pipeline 默认使用事务，让写入和设置过期时间一起执行，把 XAAD和EXPIRE打包一次发送
        with client.pipeline() as pipeline:
            # 向 stream中追加一条事件
            pipeline.xadd(
                task_stream_key(task_id),
                {"payload": json.dumps(payload, ensure_ascii=False)}, # 整个事件作为一个JSON字符串存在 payload字段
                maxlen=STREAM_MAX_LENGTH,
                approximate=True,
            )
            pipeline.expire(
                task_stream_key(task_id),
                STREAM_TTL_SECONDS,
            )

            results = pipeline.execute()

    return results[0] # XADD返回自动生成的 Stream ID

# 把 Stream 记录转换成 TaskEvent
def parse_task_event(
    event_id: str, # 从 XREAD拿到
    fields: dict[str, str],
) -> TaskEvent:
    payload = json.loads(fields["payload"])
    payload["event_id"] = event_id # 把 Redis 的 Stream ID 作为 event_id

    return TaskEvent.model_validate(payload)
```

这里有一个关键的设计是SSE的 event_id 来自redis XADD，不是自己生成的。这样SSE的id和redis续传游标就是同一个值。

Redis stream 的每条记录有自动的ID（单调递增），如果SSE的id就是 Redis Stream ID，客户端带 Last-Event-ID，服务端从该ID后继续读，天然续传；而如果SSE的id自己生成UUID作为 event_id，UUID无顺序，无法定位，服务端还需要加入UUID -> Stream位置的映射。

这部分在整体链路中的位置如下：

```Bash
Worker 执行任务
   │  publish_task_event(task_id, WORKER_RECEIVED/STEP_CHANGED/...)
   ▼
Redis Stream: creator:task:<id>:events
   │  XADD 追加（MAXLEN ~1000, TTL 24h）
   ▼
SSE 接口（GET /tasks/{id}/events）
   │  XREAD [BLOCK] STREAMS key <Last-Event-ID>
   │  → parse_task_event → 格式化成 SSE 帧
   │    id: <stream_id>
   │    event: <type>
   │    data: {...}
   ▼
浏览器 EventSource（或 fetch 流）
   │  记下最后 id；断线重连带 Last-Event-ID
   ▼
服务端从该 id 之后继续 XREAD → 续传
```

### 6.4 修改 `app/dependencies.py`

这是为SSE专门设计的一个依赖：在开始流式响应之前，完成认证、归属校验、转成TaskDetail，然后立刻关闭数据库Session，核心目的是避免SSE长连接长期占用数据库连接。

普通的接口用 `Depends(get_db)` 注入对话，当请求处理完后才关闭会话；但是对于SSE接口而言，SSE接口可能要连续推几分钟的时间，如果SSE依赖`get_db`，那么整个推流期间都需要占用数据库连接，并发SSE一多，连接池耗尽，其它接口拿不到连接，导致服务雪崩。

因此SSE依赖（`get_sse_task`）计的核心就是认证和归属查询在推流开始前就用短对话做完，查完后立刻关，SSE推流期间只读 Redis Stream，不持有DB连接。

```Python
def get_sse_task(
    task_id: UUID,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer), # 复用全局bearer
) -> TaskDetail:
    """在开始长连接前完成认证和归属查询，并关闭数据库 Session。"""
    # 短生命周期
    with SessionLocal() as db:
        # 复用已有 JWT 校验和用户查询逻辑。
        current_user = get_current_user(
            credentials=credentials,
            db=db,
        )

        # 归属查询
        repository = SqlTaskRepository(db)
        task = repository.get_owned_task(task_id, current_user.id)

        if task is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "TASK_NOT_FOUND",
                    "message": "任务不存在",
                },
            )

        return repository.to_task_detail(task) # 返回已经转换好的 TaskDetail而非ORM Task
```

### 6.5 修改 `app/routers/tasks.py`

这部分把SSE接口从阶段二的内存回放升级为真正的基于 Redis Stream的实时流，并解决了一系列生产级的问题：异步Redis、短对话查终态、断点续传、断开检测、心跳、错误处理、线程池避免阻塞事件循环等。

#### 6.5.1 调整导入

![Image](assets/images/3ea2be3765/image-01.png)

---

#### 6.5.2 增加终态查询辅助函数 `def read_task_snapshot`

当前 TaskDetail没有 `user_id `字段，因此SSE不能从它读取用户ID，为了避免增加对外字段，这里把函数简化为按照已授权的任务ID 查询（不再进行user_id的校验）

```Python
def read_task_snapshot(task_id: UUID) -> TaskDetail | None:
    """调用前必须已经完成任务归属校验。"""
    with SessionLocal() as db:
        repository = SqlTaskRepository(db)
        task = repository.get_task(task_id)

        if task is None:
            return None

        return repository.to_task_detail(task)
```

这里可以直接用 `get_task()`查询，因为 `get_sse_task `已在建立连接前用 `get_owned_task `校验过归属——流期间查的是同一条已授权任务，无需重复校验。

![Image](assets/images/3ea2be3765/image-02.png)

---

#### 6.5.3 新的 SSE 路由

```Python
# 新的真正的基于 redis stream的sse接口
@router.get("/{task_id}/events")
async def stream_task_events(
    task_id: UUID, 
    request: Request, # 用于 is_disconnected() 检测断开
    # 浏览器重连自动带，续传游标
    last_event_id: str | None = Header(
        default=None,
        alias="Last-Event-ID",
    ),
    # 流前认证+归属校验+快照
    initial_task: TaskDetail = Depends(get_sse_task), # get_sse_task 抛401/404
) -> StreamingResponse:

    # 校验 Last-Event-ID 格式
    if (
        last_event_id is not None
        and STREAM_ID_PATTERN.fullmatch(last_event_id) is None # Redis Stream ID 格式
    ):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "INVALID_EVENT_ID",
                "message": "Last-Event-ID 格式不正确",
            },
        )

    # 首次连接从头回放；重连则读取指定 ID 之后的事件。
    cursor = last_event_id or "0-0"

    # 创建异步客户端
    client = AsyncRedis.from_url(
        get_progress_redis_url(),
        decode_responses=True,
        socket_connect_timeout=3,
        socket_timeout=10,
    )

    # 在响应头发出之前检查 Redis，失败时才能返回 HTTP 503。
    try:
        await client.ping()
    except RedisError as exc:
        await client.aclose()

        # 进度服务不可用（Redis挂了），但是任务本身可能还在执行
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PROGRESS_UNAVAILABLE",
                "message": "进度服务暂时不可用，请通过任务查询接口查看状态",
            },
        ) from exc

    async def generate():
        nonlocal cursor

        try:
            while True:
                # 客户端断开 -> 退出生成器（停止读redis、释放资源）
                if await request.is_disconnected():
                    return

                # 读 redis stream
                batches = await client.xread(
                    streams={task_stream_key(task_id): cursor}, # 从 cursor之后读
                    count=100, # 最多100条
                    block=5000, # 异步阻塞
                )

                if batches:
                    for _, entries in batches:
                        for event_id, fields in entries:
                            event = parse_task_event(event_id, fields)
                            cursor = event_id # 更新游标

                            yield format_sse(event) # 逐条解析，yield给客户端

                            if event.type in {
                                EventType.COMPLETED,
                                EventType.FAILED,
                            }:
                                return

                    continue

                # 兜底逻辑：不能只靠redis判断任务结束
                # 没有新事件时检查数据库终态。
                # 同步数据库查询放入线程池，避免阻塞异步事件循环。
            
                snapshot = await run_in_threadpool( # 丢到线程池，防止异步生成器里直接调用阻塞事件循环
                    read_task_snapshot, # 同步 DB 查询
                    task_id,
                )

                # 任务被删
                if snapshot is None:
                    return

                if snapshot.status in TERMINAL_STATUSES:
                    # 这是状态快照，不是 Redis 中的可续传事件，所以没有 id。
                    data = json.dumps(
                        snapshot.model_dump(mode="json"),
                        ensure_ascii=False,
                    )

                    yield (
                        "event: task_snapshot\n"
                        f"data: {data}\n\n"
                    )
                    return

                # SSE 注释行：保持连接，不代表业务进度发生变化。
                yield ": ping\n\n"

        # 客户端断开时候 starlette可能取消任务
        except asyncio.CancelledError:
            raise

        except RedisError:
            logger.exception(
                "Redis progress stream failed for task %s",
                task_id,
            )

            # 此时 HTTP 200 响应头已经发送，不能再改成 HTTP 503。
            # 也不能发送业务 failed，任务本身可能仍然正常执行。
            yield (
                "event: stream_error\n"
                'data: {"code":"PROGRESS_UNAVAILABLE",'
                '"message":"进度连接中断，请重新连接或查询任务状态"}\n\n'
            )

        finally:
            await client.aclose() # 无论怎么退出，关闭 redis客户端

    return StreamingResponse( # 标准 SSE 响应头
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
```

每条空闲 SSE 连接会大约每 5 秒查询一次数据库，用来兜底终态。这是本阶段为了实现简单、避免遗漏终止事件的取舍；后续并发较高时再根据实际负载调整。

整体流程：

```Python
GET /tasks/{id}/events  [Last-Event-ID]
  │
  ├─ get_sse_task：认证(401) + 归属(404) + 快照（短会话）
  ├─ 校验 Last-Event-ID 格式（400）
  ├─ 建 AsyncRedis + ping（失败 503，流前）
  │
  ├─ generate():
  │    loop:
  │      ├─ 客户端断开？→ 退出
  │      ├─ XREAD (block 5s, 从 cursor)
  │      │    ├─ 有事件 → 生成器里XREAD异步读Stream，逐条 yield；终态 COMPLETED/FAILED → 退出
  │      │    └─ 无事件 ↓
  │      ├─ 线程池查 DB 快照
  │      │    ├─ 无 → 退出
  │      │    ├─ 终态 → yield task_snapshot（无 id）→ 退出
  │      │    └─ 非终态 → yield ": ping"（心跳）→ 继续
  │      └─ (循环)
  │
  ├─ except CancelledError → raise（干净退出）
  ├─ except RedisError → yield stream_error（不改状态码）
  └─ finally → aclose()
```

### 6.6 修改 `worker/tasks.py`

把worker从纯日志桩升级为收到任务并发布 WORKER_RECEIVED 进度事件。

```Python
@celery_app.task(name="creator_review.run_task")
def run_review_task(task_id: str) -> None:
    task_uuid = UUID(task_id)
    # 日志确认worker收到消息
    logger.info("Received review task: %s", task_uuid)

    try:
        event_id = publish_task_event(
            task_id=task_uuid,
            event_type=EventType.WORKER_RECEIVED, # 只表示worker收到
            message="Worker 已接收任务，等待接入 Agent 执行",
        )

        logger.info("Published progress event: %s", event_id)

    except RedisError:
        # 进度发布失败不应该让业务执行因此失败，redis挂了不能连累任务
        logger.exception(
            "Failed to publish worker receipt for task %s",
            task_uuid,
        )

    # 后续阶段在这里接入真实 Agent。
```

这一步暂时不把任务修改为 `RUNNING` 或 `SUCCEEDED`。

目前 Worker 还没有真正执行 Agent，因此这两个状态不能仅凭收到消息就填写。

### 6.7 新增 `scripts/publish_demo_progress.py`

为了不依赖真实 Agent 就能验证实时推送，增加一个明确的演示脚本。

用于在不依赖真实 Agent 的情况下，手动向指定任务发布一条 `STEP_CHANGED` 进度事件，从而验证「Worker/脚本 → Redis Stream → SSE → 浏览器」这条实时推送通道是否打通。

它和 `dispatch_outbox.py` 一样，是「分阶段验证基础设施」的脚本——只验证通道，不碰业务、不改状态。

```Python
def main() -> None:
    parser = argparse.ArgumentParser(
        description="向指定任务发布一条演示进度，不修改数据库状态",
    )

    parser.add_argument("task_id", type=UUID)

    parser.add_argument(
        "--step",
        required=True,
        choices=[step.value for step in CurrentStep],
    )

    parser.add_argument(
        "--message",
        default="演示进度事件",
    )

    args = parser.parse_args()

    # 发布事件
    event_id = publish_task_event( # 写 redis stream，返回 stream ID
        task_id=args.task_id,
        event_type=EventType.STEP_CHANGED, # 固定任务类型是步骤变化
        step=CurrentStep(args.step),
        message=args.message,
    )

    # 方便用户确认发布成功，拿这个ID去对照SSE输出
    print(f"Published event: {event_id}")

if __name__ == "__main__":
    main()
```

### 6.8 阶段六测试

#### 6.8.1 测试流程

##### 6.8.1.1 启动 docker

```Plain Text
cd .\integration
docker compose up -d postgres redis
```

![Image](assets/images/3ea2be3765/image-03.png)

---

##### 6.8.1.2 设置环境变量并启动API

```Plain Text
cd review-gateway

$env:DATABASE_URL = "postgresql+psycopg://creator_review:creator_review@localhost:5432/creator_review_test"
$env:JWT_SECRET = "test-only-secret-for-review-gateway"
$env:CELERY_BROKER_URL = "redis://localhost:6379/0"
$env:PROGRESS_REDIS_URL = "redis://localhost:6379/2"

python -m uvicorn app.main:app --reload
```

![Image](assets/images/3ea2be3765/image-04.png)

---

##### 6.8.1.3 启动 celery worker

再开 PowerShell（窗口3），激活同一个虚拟环境，进入 `review-gateway`。

设置相同配置：

```Plain Text
$env:DATABASE_URL = "postgresql+psycopg://creator_review:creator_review@localhost:5432/creator_review_test"
$env:CELERY_BROKER_URL = "redis://localhost:6379/0"
$env:PROGRESS_REDIS_URL = "redis://localhost:6379/2"

python -m celery -A worker.celery_app:celery_app worker --loglevel=info --pool=solo
```

![Image](assets/images/3ea2be3765/image-05.png)

---

##### 6.8.1.5 登录并创建任务

再开一个操作请求的 PowerShell：

```Plain Text
$loginBody = @{
    username = "alice"
    password = "alice-password"
} | ConvertTo-Json

$login = Invoke-RestMethod `
    -Uri "http://127.0.0.1:8000/api/auth/login" `
    -Method Post `
    -ContentType "application/json" `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($loginBody))

$token = $login.access_token
```

![Image](assets/images/3ea2be3765/image-06.png)

这里要求 `alice` 已存在于本次使用的开发数据库中。

创建任务：

```Plain Text
$headers = @{
    Authorization = "Bearer $token"
    "Idempotency-Key" = [guid]::NewGuid().ToString()
}

$body = @{
    video_input = "https://www.bilibili.com/video/BV1HgHP6BEjj"
    user_question = "为什么点赞率不低，但评论和转发很少？"
} | ConvertTo-Json

$task = Invoke-RestMethod `
    -Uri "http://127.0.0.1:8000/api/tasks" `
    -Method Post `
    -Headers $headers `
    -ContentType "application/json" `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($body))

$taskId = $task.task_id
$taskId
```

![Image](assets/images/3ea2be3765/image-07.png)

```Plain Text
e578158f-67d0-41b0-8e95-37f57cc6acd7
```

---

##### 6.8.1.6 投递 Outbox

在另外一个配置好开发数据库和 Broker 的 `review-gateway` PowerShell （窗口5）中运行投递代码：

```Plain Text
python -m scripts.dispatch_outbox
```

![Image](assets/images/3ea2be3765/image-08.png)

Worker 打印：

![Image](assets/images/3ea2be3765/image-09.png)

```Plain Text
Received review task: ...
Published progress event: ...
```

---

##### 6.8.1.7 连接 SSE，验证历史回放

回到保存了 token、taskId 的请求窗口（窗口4）：

```Plain Text
curl.exe -N `
    -H "Authorization: Bearer $token" `
    "http://127.0.0.1:8000/api/tasks/$taskId/events"
```

立即看到 Worker 之前写入的事件：

![Image](assets/images/3ea2be3765/image-10.png)

```Bash
(creator_env) PS D:\项目\creator-assistant-agent-main\review-gateway> curl.exe -N `
>>     -H "Authorization: Bearer $token" `
>>     "http://127.0.0.1:8000/api/tasks/$taskId/events"
id: 1797087906626-0
event: worker_received
data: {"event_id": "1797087906626-0", "task_id": "e578158f-67d0-41b0-8e95-37f57cc6acd7", "type": "worker_received", "step": null, "message": "Worker 已接收任务，等待接入 Agent执行", "occurred_at": "2026-12-12T15:05:06.603673Z"}

curl: (18) transfer closed with outstanding read data remaining
```

`curl.exe -N` 会持续保持连接，这不是卡住。

但是过了几秒就停止了：

![Image](assets/images/3ea2be3765/image-11.png)

正常情况下，收到 `worker_received` 后，SSE 应继续保持连接；大约 5 秒没有新事件时，会发送 `: ping`。

新 SSE 函数引用了 `STREAM_ID_PATTERN`、`TERMINAL_STATUSES` 和 `logger`，但文件中都没有定义。收到第一条事件后，函数继续等待；Redis 等待超时后执行数据库状态检查，遇到未定义的 `TERMINAL_STATUSES` 就会抛出 `NameError`，导致流提前关闭。

在 `tasks.py` 的 `router = APIRouter(...)` 后添加：

```Python
logger = logging.getLogger(__name__)

STREAM_ID_PATTERN = re.compile(r"^\d+-\d+$")

TERMINAL_STATUSES = {
    TaskStatus.SUCCEEDED,
    TaskStatus.FAILED,
}
```

保存后重启 FastAPI，再连接 SSE。没有新事件时，看到：

![Image](assets/images/3ea2be3765/image-12.png)



---

##### 6.8.1.8 验证新事件实时到达

保持上面的 SSE 窗口连接。

另开一个 `review-gateway` PowerShell，设置：

```Plain Text
$env:PROGRESS_REDIS_URL = "redis://localhost:6379/2"
$taskId = "e578158f-67d0-41b0-8e95-37f57cc6acd7"
```

发布：

```Plain Text
python -m scripts.publish_demo_progress $taskId `
    --step planning `
    --message "演示：正在制定分析计划"
```

再发布：

```Plain Text
python -m scripts.publish_demo_progress $taskId `
    --step data_collection `
    --message "演示：正在采集视频数据"
```

![Image](assets/images/3ea2be3765/image-13.png)

sse窗口（窗口4）;

![Image](assets/images/3ea2be3765/image-14.png)

原来的 SSE 窗口实时出现两条 `step_changed`。

---

##### 6.8.1.9 验证断线续传

记下 `planning` 那条事件的 `id`。

```Plain Text
1797088749586-0
```

在 SSE 窗口（窗口4）按 `Ctrl+C`，然后：

```Plain Text
$lastEventId = "1797088749586-0"

curl.exe -N `
    -H "Authorization: Bearer $token" `
    -H "Last-Event-ID: $lastEventId" `
    "http://127.0.0.1:8000/api/tasks/$taskId/events"
```

![Image](assets/images/3ea2be3765/image-15.png)

只回放他之后的事件，不会再次返回planning。

---

##### 6.8.1.10 验证 Redis 故障

在本地开发环境中，停止 Redis：

```Plain Text
docker compose stop redis
```

![Image](assets/images/3ea2be3765/image-16.png)

![Image](assets/images/3ea2be3765/image-17.png)

随后新建 SSE 连接，预期 `503`。

如果是已经建立的连接，收到 `stream_error` 后关闭，或者连接因网络错误结束；

![Image](assets/images/3ea2be3765/image-18.png)

任务不能因此自动变成 `FAILED`。

这时继续调用：

```Plain Text
Invoke-RestMethod `
    -Uri "http://127.0.0.1:8000/api/tasks/$taskId" `
    -Headers @{ Authorization = "Bearer $token" }
```

数据库任务查询仍然正常。

![Image](assets/images/3ea2be3765/image-19.png)

最后恢复：

```Plain Text
docker compose start redis
```

![Image](assets/images/3ea2be3765/image-20.png)

又可以重新连接SSE。

---



