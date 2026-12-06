# 阶段二：搭建 FastAPI 应用层-261206

## 阶段二：搭建 FastAPI 应用层

阶段二负责把阶段一的pydantic模型接入 FastAPI，形成一个可以访问的HTTP应用层，这个阶段数据不入库，暂不接入 PostgreSQL、Redis、Celery、JWT和真实的agent worker。

### 2.1 新增目录结构

```Python
review-gateway/
└── app/
    ├── main.py                 # 新增：创建 FastAPI 实例并挂载路由
    ├── dependencies.py         # 新增：向路由提供仓储对象（暂时代替数据库）
    ├── task_store.py           # 新增：暂时保存任务、事件和经验ID
    └── routers/
        ├── __init__.py
        └── tasks.py            # 新增：定义HTTP路由和接口行为
```

### 2.2 FastAPI 路由的组成部分

路由接口的实例：

```Python
@router.post(
    "",
    response_model=TaskAccepted,
    status_code=status.HTTP_202_ACCEPTED,
)
def create_task(payload: CreateTaskRequest):
    pass
```

其中主要有四个组成部分：

- `@router.post("")`: 使用的方法

- `payload: CreateTaskRequest`: FastAPI自动读取JSON并校验

- `response_model=TaskAccepted`: 限制响应格式

- `status_code`: 任务异步处理成功返回状态码 

### 2.3 实现内存任务仓储

暂时不使用数据库存储，只设计Python进程内存，这会导致服务重启后数据会丢失，多个worker之间无法共享数据，其用途只是为了验证本阶段的FastAPI 接口行为，后续改接PostgreSQL时候，只需要替换存储文件即可，不再需要改动路由层。

`review-gateway/app/task_store.py`是 review-gateway 里的内存版任务存储层，负责创建任务、保存任务、查询任务，以及基于已有任务派生“纠偏任务”。

```Python
from dataclasses import dataclass, field
from datetime import datetime, timezone
from uuid import UUID, uuid4
from app.schemas import (
    CreateTaskRequest,
    CurrentStep,
    EventType,
    TaskDetail,
    TaskEvent,
    TaskStatus,
)

# 一条任务的完整记录：任务详情 + 原始请求 + 事件列表 + 可选关联
@dataclass
class TaskRecord:
    detail: TaskDetail # 任务详情
    request: CreateTaskRequest # 原始请求参数
    events: list[TaskEvent] = field(default_factory=list) # 事件流
    experience_id: UUID | None = None # 关联的经验ID

class MemoryTaskStore:
    def __init__(self) -> None:
        self._tasks: dict[UUID, TaskRecord] = {} # 字典存储：{task_id: TaskRecord}
    # 创建任务
    def create_task(self, payload: CreateTaskRequest, parent_task_id: UUID | None = None) -> TaskRecord:
        task_id = uuid4() # 生成UUID
        now = datetime.now(timezone.utc) # 当前 UTC 时间

        detail = TaskDetail(
            task_id=task_id, 
            status=TaskStatus.PENDING,
            current_step=None,
            parent_task_id=parent_task_id, # 支持子任务关联父任务
            created_at=now,
            updated_at=now,
        )

        accepted_event = TaskEvent(
            event_id=f"{int(now.timestamp() * 1000)}-0",
            task_id=task_id,
            type=EventType.TASK_ACCEPTED,
            message="任务已创建，等待执行",
        )

        record = TaskRecord(
            detail=detail,
            request=payload,
            events=[accepted_event]
        )
        self._tasks[task_id] = record # 存入字典
        return record

    # 查询任务
    def get_task(self, task_id: UUID) -> TaskRecord | None:
        return self._tasks.get(task_id)

    # 创建纠偏子任务，把用户纠偏追加到原问题后面
    def create_correction_task(self, parent: TaskRecord, correction: str) -> TaskRecord:
        new_payload = CreateTaskRequest(
            video_input=parent.request.video_input,
            user_question=(
                f"{parent.request.user_question}\n"
                f"用户纠偏: {correction}"
            ),
        )
        return self.create_task(
            payload=new_payload,
            parent_task_id=parent.detail.task_id,
        )
```

### 2.4 实现依赖注入

`review-gateway/app/dependencies.py`：

```Python
from app.task_store import MemoryTaskStore

# 下划线表示模块私有，外部不直接import，而是通过下面函数获取
_task_store = MemoryTaskStore()

def get_task_store() -> MemoryTaskStore:
    return _task_store # 直接返回全局实例
```

FastAPI的依赖注入实现了路由函数和存储的解耦，在路由中只需要 `store: MemoryTaskStore = Depends(get_task_store)`，表示在FastAPI处理请求前，自动调用 `get_task_store()`，把返回 `MemoryTaskStore`实例赋值给 `store` 参数。路由函数不需要关注store从哪来怎么来，直接用即可。

后续用 PostgreSQL替换内存存储时候，只需要在`dependencies.py`中修改 :

```Python
_task_store = PostgresTaskStore(db_url="...")
```

路由函数还是保持`store: MemoryTaskStore = Depends(get_task_store)`不变即可完成替代。

这背后的原理是 FastAPI 并不是把 `get_task_score()`这个函数写死，而是把它当成一个依赖标识去查覆盖表，如果有覆盖（overrides），调用覆盖后的函数，如果没有覆盖。调用原函数。

这就是依赖注入便于进行测试的原因：

```Python
# 测试里
from app.dependencies import get_task_store

def fake_store():
    store = MemoryTaskStore()
    store.create_task(...)   # 预置测试数据
    return store

app.dependency_overrides[get_task_store] = fake_store
```

`app.dependency_overrides` 本质上是一个key-value 字典：

```Python
app.dependency_overrides = {
    原始依赖函数: 替换函数,
}
```

请求进来时候，FastAPI本来想调用 `get_task_score`，但是因为查表发现它被登记了替代品，就改为调用 `fake_store`。

通过以下两个例子的对比可以看出 FastAPI 依赖注入的优势：

写法A（可覆盖）：

```Python
# dependencies.py
_task_store = MemoryTaskStore()
def get_task_store():
    return _task_store

# route.py
from app.dependencies **import get_task_store # dependency_overrides可换**

@app.get("/tasks/{task_id}")
def get_task(task_id: UUID, **store: MemoryTaskStore = Depends(get_task_store)**):
    ...
```

写法B（直接import变量）：

```Python
# route.py
from app.dependencies **import _task_store # 模块导入时候就绑定死了，无法替换**

@app.get("/tasks/{task_id}")
def get_task(task_id: UUID, **store: MemoryTaskStore = _task_store**):  # 直接引用
    ...
```

这里有一个疑问，原函数和替换函数是否需要签名一致？答案是否定的，因为如果强行一致会带来冗余，比如 `fake_store`函数并不需要db参数，FastAPI的选择是按照替换函数自己的签名去解析它的依赖，让开发者去保障接口的兼容性——调用能成立、接口返回值能用就行，没有强制要求必须完全签名一致。在工程里最稳妥的做法就是定义一个 `TaskStore`抽象接口，让原函数和替换函数都返回该接口类型。

### 2.5 实现任务路由

`review-gateway/app/routers/tasks.py`，通过 FastAPI 的`APIRouter`

#### 2.5.1 基础导入和路由对象

```Python
import json
from collections.abc import Iterator
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse

from app.dependencies import get_task_store
from app.schemas import (
    ConfirmationAccepted,
    ConfirmationRequest,
    CorrectionAccepted,
    CorrectionRequest,
    CreateTaskRequest,
    EventType,
    TaskAccepted,
    TaskDetail,
    TaskEvent,
    TaskStatus,
)
from app.task_store import MemoryTaskStore


router = APIRouter(
    prefix="/tasks",
    tags=["tasks"],
)
```

#### 2.5.2 查询任务的辅助函数

负责按照ID查任务，查不到抛出 404：

```Python
# 定义查询任务的辅助函数
def get_record_or_404(task_id: UUID, store: MemoryTaskStore):
    record = store.get_task(task_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "TASK_NOT_FOUND", "message": "任务不存在"},
        )
    return record
```

#### 2.5.3 创建任务接口

这个接口只负责接受请求（`payload`），pydantic校验（`response_model`），创建PENDING任务（`store.create_task`），返回任务ID（`TaskAccepted.task_id`）

```Python
@router.post(
    "",
    response_model=TaskAccepted,
    status_code=status.HTTP_202_ACCEPTED,
)
def create_task(
    payload: CreateTaskRequest,
    store: MemoryTaskStore = Depends(get_task_store),
) -> TaskAccepted:
    record = store.create_task(payload)

    return TaskAccepted(
        task_id=record.detail.task_id,
        status=record.detail.status,
    )
```

#### 2.5.4 查询任务接口

复用 `get_record_or_404`函数查询任务

```Python
@router.get("/{task_id}", response_model=TaskDetail)
def get_task(
    task_id: UUID, 
    store: MemoryTaskStore = Depends(get_task_store),
) -> TaskDetail:
    record = get_record_or_404(task_id, store)
    return record.detail
```

#### 2.5.5 SSE事件接口

这部分的代码目前只能返回当前保存的事件，返回后SSE连接结束，不能监听实时变化，不不支持断线续传，没有 worker实时产生事件，未来真正的实时SSE会在后续阶段改为从 redis stream读取，实现真正实时（有新事件触发），断线续传（Last-Event-ID），持久化（不会像pub/sub丢消息）。

##### 2.5.5.1 格式化单条SSE事件

```Python
def format_sse(event: TaskEvent) -> str:
    payload = event.model_dump(mode="json")

    return (
        f"id: {event.event_id}\n"
        f"event: {event.type.value}\n"
        f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
    )
```

SSE标准格式：每条事件由多个字段行组成，以\n\n两个换行结束：

- id：事件ID，浏览器可用于断线续传，配合 Last-Event-ID

- event：事件类型，前端可监听

- data：数据负载，JSON字符串

##### 2.5.5.2 流式返回已有事件

```Python
@router.get("/{task_id}/events")
def stream_task_events(
    task_id: UUID,
    store: MemoryTaskStore = Depends(get_task_store),
) -> StreamingResponse:
    record = get_record_or_404(task_id, store)
    def generate() -> Iterator[str]:
        for event in record.events:
            yield format_sse(event)
    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
```

使用 `StreamingResponse`+`media_type="text/event-stream"`实现标准的SSE响应。

#### 2.5.6 纠偏接口

纠偏的本质是基于父任务创建子任务，当用户对某个已完成任务的结果不满意并提交纠偏内容时，系统不修改原任务，而是以原任务为父，创建一个新的子任务重新执行。回忆一下 task_store.py 中关于 create_correction_task的定义：

```Python
def create_correction_task(self, parent: TaskRecord, correction: str) -> TaskRecord:
        new_payload = CreateTaskRequest(
            video_input=parent.request.video_input, # 沿用父任务的视频
            user_question=(
                f"{parent.request.user_question}\n" # 保留原问题
                f"用户纠偏: {correction}" # 追加纠偏内容
            ),
        )
        return self.create_task( # 创建新任务
            payload=new_payload,
            parent_task_id=parent.detail.task_id, # 指向父任务
        )
```

纠偏机制的一个设计哲学是不直接修改原任务，而是在原任务之上开新的子任务，这是因为如果直接改原任务，会丢失原任务的历史，同时也无法追溯，无法回滚版本。而纠偏机制类似于git的commit机制，可以实现保留原任务的历史，通过 parent_task_id重建纠偏链（#1 -> #2 -> #3），每次纠偏都是一个独立记录，可回滚可回溯。

这也符合agent的上下文设计，需要让agent看同时看到原问题和纠偏问题，理解纠偏是指在原问题基础上修正什么，而不是从零开始，这里还存在一个问题，如果用户提交的纠偏内容过长，会存在context rot的风险，需要用到上下文工程的设计哲学，如何压缩上下文，如何防止context rot，是通过知识图谱还是摘要的方式设计？这个后续再谈。

纠偏有一个很重要的前提，只要当本轮任务`SUCCEEDED`，有结果生成，才有纠偏的必要：

```Python
@router.post(
    "/{task_id}/corrections",
    response_model=CorrectionAccepted,
    status_code=status.HTTP_202_ACCEPTED,
)
def create_correction_task(
    task_id: UUID,
    payload: CorrectionRequest,
    store: MemoryTaskStore = Depends(get_task_store),
) -> CorrectionAccepted:
    parent = get_record_or_404(task_id, store)

    if parent.detail.status != TaskStatus.SUCCEEDED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "TASK_NOT_COMPLETED",
                "message": "只有已完成任务才能提交纠偏",
            },
        )

    child = store.create_correction_task(
        parent=parent,
        correction=payload.correction,
    )

    return CorrectionAccepted(
        task_id=child.detail.task_id,
        status=child.detail.status,
    )
```

#### 2.5.7 经验沉淀接口（幂等设计）

只有任务成功才能沉淀经验，重复确认返回同一个 `experience_id`，保证多次调用结果一致，避免重复沉淀。

```Python
@router.post(
    "/{task_id}/confirmation",
    response_model=ConfirmationAccepted,
)
def confirm_task(
    task_id: UUID,
    payload: ConfirmationRequest,
    store: MemoryTaskStore = Depends(get_task_store),
) -> ConfirmationAccepted:
    record = get_record_or_404(task_id, store)

    if record.detail.status != TaskStatus.SUCCEEDED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "TASK_NOT_COMPLETED",
                "message": "只有已完成任务才能确认沉淀",
            },
        )
    # 第一次生成保存experience_id
    if record.experience_id is None:
        record.experience_id = uuid4()
    # 重复请求直接返回同一个experience_id
    return ConfirmationAccepted(
        experience_id=record.experience_id,
    )
```

### 2.6 挂载路由到 FastAPI

`review-gateway/app/main.py`：

```Python
"""FastAPI entry point for the asynchronous review gateway."""

from fastapi import FastAPI
from app.routers.tasks import router as task_router

app = FastAPI(
    title="Creator Review Gateway", 
    version="0.1.0"
)
# 为此路由组下的所有接口加上前缀
app.include_router(
    task_router,
    prefix="/api",
)

@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "review-gateway"}

```

最终的接口路径就是

```Bash
POST /api/tasks #创建任务接口
GET /api/tasks/{task_id} # 查询任务接口
GET /api/tasks/{task_id}/events # 流式返回已有事件接口
POST /api/tasks/{task_id}/corrections # 纠偏接口
POST /api/tasks/{task_id}/confirmation # 沉淀接口
```

### 2.7 阶段二测试与验证

#### 2.7.1 启动运行

安装后依赖后进入目录和虚拟环境，运行：

```Python
python -m uvicorn app.main:app --reload
```

![Image](assets/images/52e13b037c/image-01.png)

以上swagger界面显示api正常。

> Swagger UI界面就像是一个操作平台，可以让开发者方便地对API进行测试，同时还能查看详细的API文档。
> 
> 

---

#### 2.7.2 swagger界面手动测试

因为纠偏接口与沉淀接口必须当status是SUCCEEDED时才生效，所以本阶段先不测试。

##### 2.7.2.1 测试创建任务接口

在 POST /api/tasks 接口输入：

```Python
{
  "video_input": "https://www.bilibili.com/video/BV1HgHP6BEjj",
  "user_question": "为什么点赞率不低，但评论和转发很少？"
}
```

发现服务器响应返回了500，表示服务器处理请求时抛出了未处理的异常**，**

根据uvicorn的终端报错定位到问题：

![Image](assets/images/52e13b037c/image-02.png)

![Image](assets/images/52e13b037c/image-03.png)

**发现 task_store文件中初始化函数拼错了：**

```Python
def __int__(self) 修改为 def __init__(self)
```

因为有--reload命名，修改后即时生效，重新在swagger界面测试接口，输出：

![Image](assets/images/52e13b037c/image-04.png)

可以看到server response 是202代表已经创建成功，同时终端也显示正常。

---

在POST /api/tasks 接口输入提交空问题：

```Python
{
  "video_input": "BV1HgHP6BEjj",
  "user_question": ""
}
```

![Image](assets/images/52e13b037c/image-05.png)

查阅`task-contract.md` 文档发现返回预期的422错误表名请求字段不符合pydantic契约。

```Python
| 状态码 | 含义 |
|---|---|
| `401` | 缺少或无效的身份认证。 |
| `404` | 任务不存在，或任务不属于当前用户。 |
| `409` | 当前任务状态不允许该操作，例如任务尚未完成就纠偏或确认。 |
| `422` | 请求字段不符合 Pydantic 契约。 |
```

---

##### 2.7.2.2 测试查询任务接口

GET /api/tasks/{task_id}接口中输入2.7.2.1 中得到的 task_id进行查询：

![Image](assets/images/52e13b037c/image-06.png)

发现能够完整返回这个task的detail信息，并且符合TaskDetail的校验

```YAML
class TaskDetail(BaseModel):
    task_id: UUID
    status: TaskStatus
    current_step: CurrentStep | None = None
    parent_task_id: UUID | None = None
    created_at: datetime 
    updated_at: datetime 
    started_at: datetime | None = None
    finished_at: datetime | None = None
    result: TaskResult | None = None
    error: TaskError | None = None 
```

---

访问随机的task_id：

```Python
GET /api/tasks/00000000-0000-0000-0000-000000000000
```

![Image](assets/images/52e13b037c/image-07.png)

查阅`task-contract.md` 文档404错误码说明任务不存在或者任务不属于当前用户。

```Python
| 状态码 | 含义 |
|---|---|
| `401` | 缺少或无效的身份认证。 |
| `404` | 任务不存在，或任务不属于当前用户。 |
| `409` | 当前任务状态不允许该操作，例如任务尚未完成就纠偏或确认。 |
| `422` | 请求字段不符合 Pydantic 契约。 |
```

---

##### 2.7.2.3 测试流式返回已有事件接口

GET /api/tasks/{task_id}/events 输入同样的task_id：

![Image](assets/images/52e13b037c/image-08.png)

返回符合 StreamingResponse的格式：id + event + data，同时响应头也与代码中规定设计的一致、





