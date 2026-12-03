# 后端开发中期项目扩展-long-running-api-demo-261201-261203

## 项目二：long-running-api-demo

## 1、项目结构

用户提交一个可能耗时较长的任务，API 先在 PostgreSQL 创建任务记录，再把执行工作交给 Celery Worker，立即返回 `task_id`。Worker 执行时更新数据库记录和 Redis 中的临时进度。用户可以通过普通 GET 查询持久状态，也可以通过 SSE 持续观察进度。

```Plain Text
浏览器
  │ POST /tasks
  ▼
FastAPI ──写入 PENDING──▶ PostgreSQL
  │
  └──发送任务──▶ Redis Broker ──领取──▶ Celery Worker
                                      ├──更新任务、日志──▶ PostgreSQL
                                      ├──更新实时进度──▶ Redis Result Backend
                                      └──调用模拟外部服务或抓取网站

浏览器 ──GET /tasks/{id}──────▶ FastAPI ──读取──▶ PostgreSQL
浏览器 ──GET /tasks/{id}/stream▶ FastAPI ──读取──▶ Redis Result Backend
```

项目支持两类任务：

- `vector_processing`：模拟分批处理向量，每一步更新进度，并间歇调用一个可能失败的模拟外部服务。

- `web_scrape`：请求网页，用 BeautifulSoup 提取标题、描述和页面元素数量。

项目目录如下：

```Python
long-running-api-demo/
├── app/
│   ├── api/          # API 路由与端点
        ├── router.py # 汇总 API 路由
        ├── endpoints/tasks.py # 提交、列表、详情、日志、取消、SSE接口
│   ├── core/         # 配置、数据库、Celery 初始化设置
        ├── config.py # 从环境变量读取 redis 和数据库地址
        ├── database.py # API 异步会话，worker 同步对话及建表
        ├── celery_app.py # celery 实例、任务注册、可靠性选项
        ├── telemetry.py # OpenTeletry 追踪配置
│   ├── models/       # SQLAlchemy 数据模型
        ├── job.py    # Job和JobLog 数据库表
│   ├── schemas/      # Pydantic 数据模型
        ├── job.py    # 请求校验和响应结构
│   ├── worker/       # Celery 任务逻辑。真正执行任务、更新状态、重试和写日志
│   └── main.py       # 创建FastAPI应用、注册路由、启动时建表、配置追踪、提供首页
│   ├── services
        ├── mock_external.py # 模拟有延迟、偶尔失败的
│   ├── static
        ├── index.html # 页面、任务提交、SSE客户端和进度条
            
├── docs/             # 技术指南文档
├── scripts/          # 实用脚本（验证、测试、运行）
│   ├── verify_scraper.py
│   └── run_dev.py
├── docker-compose.yml # 提供 api、worker、redis、postgres、jaeger、flower 服务
├── Dockerfile
├── requirements.txt
├── run.py            # 生产环境入口
├── README.md
├── RELEASE_NOTES.md
└── .gitignore
```

## 2、项目代码

先看关键文件

### `2.1 app/main.py`

```Python
启动
 │
 ├─ init_tracer("api-service")      ← 先配追踪（含 Jaeger exporter）
 │
 ├─ app = FastAPI(...)              ← 创建应用
 ├─ instrument_fastapi(app)         ← 开启 HTTP 自动埋点
 ├─ mount /static                   ← 挂静态资源
 ├─ 注册 startup: await init_db()   ← 建表（依赖 models 已被导入）
 ├─ 定义 GET /
 └─ include_router(api_router)      ← 挂业务路由
 │
 ▼
startup 事件触发 → init_db() → 开始接收请求
```

负责：初始化应用、注册路由、挂载静态文件、启动时初始化数据库，并集成 OpenTelemetry 全链路追踪。

> **OpenTelemetry（简称 OTel）** 是一个开源、与供应商中立的可观测性框架和工具集，用于统一生成、采集、处理和导出应用的遥测数据。它本身不负责存储或可视化数据，而是将数据转发给 Prometheus、Jaeger、Grafana 或商业监控平台进行分析和展示。
> 
> 



```Python
"""
主应用的入口.
初始化FastAPI -> 注册路由 -> 配置 OpenTelemrtry链路追踪
"""

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles # 挂载静态资源目录
from fastapi.responses import FileResponse
from app.core.config import settings
from app.core.database import init_db
from app.api.router import api_router
# SQLAlchemy 的 Base.metadata 只有在模型类被导入（定义）时才会登记表结构。
import app.models.job

from app.core.telemetry import init_tracer, instrument_fastapi

# 在创建 FastAPI 应用之前初始化追踪器，服务名设为 "api-service"
# 配置 OpenTelemetry 的 TracerProvider，让后续产生的span能够上报到 Jaeger
init_tracer("api-service")

@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        # 异步初始化数据库（建表/迁移/连接池预热）
        await init_db()
    except Exception as e:
        print(f"STARTUP ERROR: {e}")  # 在生产环节建议改用 logging
        # Keep running to allow diagnosis, or re-raise if fatal
        # raise e

    yield

app = FastAPI(title=settings.PROJECT_NAME, lifespan=lifespan)

# 调用 OpenTelemetry 的 FastAPI自动插桩，为每个进入的HTTP请求都会自动生成一个span，记录路径、方法、状态码、耗时等
instrument_fastapi(app)

# 把 app/static/ 目录挂到 URL /static，供前端页面引用 CSS/JS。
app.mount("/static", StaticFiles(directory="app/static"), name="static")

@app.get("/")
async def read_root():
    # 访问 / 时直接返回静态 HTML 文件，作为演示 UI 的入口页
    return FileResponse('app/static/index.html')

app.include_router(api_router)

```

原来的项目代码中的`@app.on_event("startup")` 在较新的 FastAPI/Starlette 中已被标记为废弃，推荐改用 `lifespan` 上下文管理器（`@asynccontextmanager` 写法）。

`StaticFiles` 用一行挂载就把「本地目录 → URL 路径」映射成高效的静态文件服务，省去逐文件写路由、自带缓存/条件请求/安全防护等能力，让后端能低成本地自托管前端资源、实现前后端同源部署，同时保持业务路由与静态资源的清晰分离——这就是工程中普遍采用它的原因。

> 补充边界：它适合中小规模、演示、内网工具、前后端同源场景；大规模公网生产通常仍把静态资源交给 Nginx/CDN，因为它们在缓存、压缩、TLS、边缘分发上更专业。`StaticFiles` 的价值在于「开箱即用、代码零负担」，而非替代专业静态服务器。
> 
> 

---

### `2.2 app/api/endpoints/tasks.py`

这是 `long-running-api-demo` 项目的任务相关 API 路由文件，实现了「异步任务队列模式」的完整闭环：提交、列表、查询、日志、取消、SSE 流式推送。相比之前 `fastapi-celery` 的极简版，这里工程化程度高很多——引入了 PostgreSQL 持久化、Pydantic 响应模型、Celery task_id 与数据库主键绑定、SSE 实时推送。

```Bash
客户端
  │  POST /tasks ──────────────> ① 落库 Job(PENDING) ② 发 Celery 任务(task_id=DB主键) ③ 返回 202
  │
  ├─ GET /tasks ───────────────> 分页查 DB
  ├─ GET /tasks/{id} ──────────> 查 DB（预加载 logs）
  ├─ GET /tasks/{id}/logs ─────> 查 JobLog 表
  ├─ DELETE /tasks/{id} ───────> revoke Celery + DB 标记 CANCELLED
  └─ GET /tasks/{id}/stream ───> SSE 每秒轮询 Celery 状态，直到 ready
```

这个项目用数据库（PostgreSQL）作为任务状态的主存储，Celery 的 `AsyncResult` 只作为辅助（SSE 里读实时状态）。任务记录、日志都持久化在 DB 里，避免 Celery backend 结果过期后查不到历史。

由于项目原版本较早，需要进行以下的修改：

1. SSE 改轮询 DB：避免 backend 过期导致拿不到终态；`db` 参数也能真正用上。

2. `revoke(terminate=True)` 慎用：改优雅取消（任务内检查撤销标志 / `soft_time_limit`）。

3. `payload.dict()` 在新版 Pydantic 中废弃 → 改 `payload.model_dump()`。

4. `datetime.datetime.utcnow()` 已废弃（3.12+ 警告）→ 改 `datetime.datetime.now(datetime.UTC)`。

5. SSE 加超时与断开检测，避免资源泄漏。

6. 取消时也应更新 Celery 状态/日志，保持 DB 与任务状态一致。



修改后的代码：

```Python
"""
Task Endpoints.
Handles the submission, monitoring, and cancellation of background tasks.
Follows the Async Task Queue pattern:
1. Submit Task -> Return 202 Accepted + Task ID
2. Poll/Stream Status -> Return JSON/SSE
"""
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload
# 查询 Celery 任务状态（SSE 里用到）
from celery.result import AsyncResult
# Worker 里定义的任务 + Celery 实例
from app.worker import process_vector_data, celery_app
from app.schemas.job import TaskCreate, TaskResponse, TaskStatusResponse, LogEntry
from app.core.database import get_db
# ORM 模型 + 状态枚举
from app.models.job import Job, JobLog, JobStatus
# 构建 SSE 流式响应
from fastapi.responses import StreamingResponse
import asyncio
import json
import datetime
import time

router = APIRouter()

@router.post("/tasks", response_model=TaskResponse, status_code=202)
async def create_task(payload: TaskCreate, db: AsyncSession = Depends(get_db)):
    """
    Submit a long-running task and persist it to the database.
    """
    # Create Job record
    new_job = Job(
        input_payload=payload.model_dump(mode="json"), # Pydantic v2 废弃 .dict()
        status=JobStatus.PENDING.value
    )
    db.add(new_job)
    # 持久化到数据库，状态为 PENDING
    await db.commit()
    # 提交后刷新，拿到数据库生成的 new_job.id(主键)
    await db.refresh(new_job)

    # 用数据库主键作为 Celery task_id
    if payload.task_type == "web_scrape":
        # 任务分配方式一：按照任务名字符串发送
        task = celery_app.send_task(
            "scrape_website",
            args=[new_job.id, payload.url],
            task_id=new_job.id # #  把 DB 主键直接作为 Celery 任务 ID
        )
    else:
        # 任务分配方式二：用任务对象发送
        task = process_vector_data.apply_async(
            args=[new_job.id, payload.vector_data, payload.metadata, payload.duration],
            task_id=new_job.id
        )

    return TaskResponse(task_id=new_job.id, status="Processing") # 这里Processing是通过SSE返回给客户端的，而DB中真正存的是 PENDING

# 由 Pydantic 做输出序列化与字段裁剪。相比 Celery backend，从数据库查列表更可靠
@router.get("/tasks", response_model=list[TaskStatusResponse])
async def list_tasks(skip: int = 0, limit: int = 10, db: AsyncSession = Depends(get_db)):
    """
    任务列表（分页）
    """
    result = await db.execute(select(Job).offset(skip).limit(limit).order_by(Job.created_at.desc()))
    jobs = result.scalars().all()
    return jobs

# 查询单个任务（含日志预加载）
@router.get("/tasks/{task_id}", response_model=TaskStatusResponse)
async def get_task_status(task_id: str, db: AsyncSession = Depends(get_db)):
    """
    Get the status and details of a specific job from the database.
    """
    # 预加载关联的日志集合，避免N+1查询
    result = await db.execute(select(Job).options(selectinload(Job.logs)).where(Job.id == task_id))
    job = result.scalars().first()

    if not job:
        raise HTTPException(status_code=404, detail="Task not found")

    return job

# 任务日志
@router.get("/tasks/{task_id}/logs", response_model=list[LogEntry])
async def get_task_logs(task_id: str, db: AsyncSession = Depends(get_db)):
    """
    Retrieve logs for a specific job.
    """
    # 查JobLog表，按时间正序返回
    result = await db.execute(select(JobLog).where(JobLog.job_id == task_id).order_by(JobLog.timestamp))
    logs = result.scalars().all()
    return logs

# 取消任务
@router.delete("/tasks/{task_id}", status_code=204)
async def cancel_task(task_id: str, db: AsyncSession = Depends(get_db)):
    """
    Cancel a running task.
    """
    result = await db.execute(select(Job).where(Job.id == task_id))
    job = result.scalars().first()

    if not job:
        raise HTTPException(status_code=404, detail="Task not found")

    # revoke 把任务标记为撤销；terminate=True 会向正在执行的 worker 进程发信号强制终止（SIGTERM）
    celery_app.control.revoke(task_id, terminate=True)

    # Update DB status
    job.status = JobStatus.CANCELLED.value
    job.completed_at = datetime.datetime.now(datatime.UTC)
    await db.commit()

    return

# SSE流式推送
@router.get("/tasks/{task_id}/stream")
# SSE 的状态不用DB，直接读 celery backend，避免长时间占用依赖注入的db
async def stream_task_status(task_id: str, request: Request):
    """
    Stream task status updates using Server-Sent Events (SSE).
    """
    async def event_generator():
        MAX_DURATION = 600      # 总超时：10 分钟，兜底防永久挂起
        POLL_INTERVAL = 1       # 轮询间隔
        KEEPALIVE_INTERVAL = 15 # 空闲时发心跳，防止代理断开
        start = time.monotonic()
        last_sent = time.monotonic()

        while True:
            # 客户端断开检测
            if await request.is_disconnected():
                break

            # 总超时兜底
            if time.monotonic() - start > MAX_DURATION:
                yield f"data: {json.dumps({'task_id': task_id, 'status': 'TIMEOUT', 'result': None})}\n\n"
                break

            task_result = celery_app.AsyncResult(task_id) # 显式绑定 celery_app
            
            data = {
                "task_id": task_id,
                "status": task_result.status,
                "result": None
            }

            if task_result.status == 'PROGRESS':
                data["result"] = task_result.result
            elif task_result.ready():
                data["result"] = task_result.result
            
            yield f"data: {json.dumps(data)}\n\n" # 序列化并符合SSE格式
            last_sent = time.monotonic()

            # 任务终结则结束
            if task_result.ready():
                break

            # 空闲心跳：长时间无状态变化时发送注释行保活
            try:
                await asyncio.wait_for(asyncio.sleep(POLL_INTERVAL), timeout=POLL_INTERVAL + 5)
            except asyncio.CancelledError:
                # 客户端断开时 Starlette 可能取消该任务，干净退出
                break

            # 若距上次推送超过 KEEPALIVE_INTERVAL，发一条 SSE 注释保活
            if time.monotonic() - last_sent >= KEEPALIVE_INTERVAL:
                yield ": keepalive\n\n"
                last_sent = time.monotonic()

    return StreamingResponse(
        event_generator(), 
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",   # 关闭 Nginx 缓冲，保证实时
            "Connection": "keep-alive",
        },
    )

```

- `task_id=new_job.id`：把 DB 主键直接作为 Celery 任务 ID。这带来巨大好处：

    - DB 记录与 Celery 任务一一对应，用同一个 ID 既能查数据库、又能查 Celery 状态，无需维护映射表。

    - 查询/取消/SSE 都只需要一个 `task_id`，逻辑统一。

- ⚠️ 注意：`terminate=True` 是较激进的做法，可能中断正在写 DB 的任务，导致数据不一致；生产环境慎用，或用 `soft_time_limit` + 任务内检查撤销标志的优雅方式。

### `2.3 app/worker.py`

这是 `long-running-api-demo` 项目的任务执行层，包含了长时间运行任务的全部业务逻辑，是整套架构里最核心、最能体现「生产级」的部分。它实现了三大目标（模块 docstring 已点明）：

1. 数据库持久化（通过自定义 `DatabaseTask` 基类）

2. 弹性/容错（重试 Tenacity + 熔断 PyBreaker）

3. 可观测性（OpenTelemetry，虽然本文件里埋点不多，靠配置层接入）

需要注意，worker 里用的是 `SessionLocal`（同步会话），而 API 层用的是 `AsyncSession`（异步）。因为 Celery worker 本身是同步执行模型，用同步 DB 驱动更自然、更简单。

#### 2.3.1 熔断与重试机制

```Python
# --- 弹性配置：熔断器 + 模拟外部服务 ---

# 连续失败5次后跳闸，跳闸后60s才允许试探恢复
service_breaker = pybreaker.CircuitBreaker(state_storage=pybreaker.CircuitMemoryStorage(pybreaker.STATE_CLOSED), fail_max=5, reset_timeout=60)

mock_service = MockExternalService(failure_rate=0.3) # 模拟30%概率失败的外部服务，用来真实触发重试和熔断机制

@service_breaker # 外层熔断
@retry(          # 内层重试
    stop=stop_after_attempt(5), 
    wait=wait_exponential(multiplier=1, min=2, max=10), # 指数退避
    retry=retry_if_exception_type(ConnectionError), # 只对 ConnectionError 重试，其他异常直接抛出
    reraise=True # 重试耗尽后抛出原始异常
)
```

熔断器像电路保险丝，防止「对已故障服务的持续调用」拖垮系统。三种状态：

```Python
CLOSED（闭合，正常放行）
   │ 连续失败达 fail_max=5 次
   ▼
OPEN（断开，直接拒绝调用，不再尝试）
   │ 等待 reset_timeout=60 秒
   ▼
HALF_OPEN（半开，放一个请求试探）
   ├─ 成功 → 回到 CLOSED
   └─ 失败 → 回到 OPEN
```

- 重试处理瞬时故障（网络抖动）——短暂失败，稍等再试往往能成功。

- 熔断处理持续性故障（对方服务挂了）——重试也没用，不如快速失败、保护自己和对方。

---

#### 2.3.2 自定义基类 DatabaseTask

这部分是设计的精髓：

它利用 Celery 的任务生命周期钩子，在任务成功/失败/重试时自动把状态写回 PostgreSQL，确保 DB 是任务状态的「唯一真相源」（Source of Truth）

- 业务代码不用关心状态落库：任务函数只需 `return` 或 `raise`，`DatabaseTask` 自动处理成功/失败/重试的 DB 更新。

- DB 作为真相源：即使 Celery backend 结果过期，DB 里仍有完整的状态、结果、日志、重试次数。

- 钩子是同步的：Celery 钩子在 worker 进程里同步执行，所以用 `SessionLocal` 同步会话。

```Python
# 自定义任务基类
# 利用celery的任务生命周期钩子，在任务成功/失败/重试时自动把状态写回 postgresql，确保DB是任务状态的唯一真相源
class DatabaseTask(Task):
    """
    Custom Celery Task base class.
    Automatically updates the Job status in PostgreSQL upon success, failure, or retry.
    This ensures the Database is always the "Source of Truth" for job status.
    """
    def on_success(self, retval, task_id, args, kwargs):
        job_id = kwargs.get('job_id') or (args[0] if args else None)
        if job_id:
            with SessionLocal() as db:
                job = db.query(Job).filter(Job.id == job_id).first()
                if job:
                    job.status = JobStatus.SUCCESS.value # 更新状态
                    job.result_payload = retval # 写入任务返回值
                    job.completed_at = datetime.datetime.now(datetime.UTC)
                    db.commit()

    def on_failure(self, exc, task_id, args, kwargs, einfo):
        job_id = kwargs.get('job_id') or (args[0] if args else None)
        if job_id:
            with SessionLocal() as db:
                job = db.query(Job).filter(Job.id == job_id).first()
                if job:
                    job.status = JobStatus.FAILED.value
                    # 将错误写入日志
                    log = JobLog(job_id=job_id, level="ERROR", message=str(exc))
                    db.add(log)
                    job.completed_at = datetime.datetime.now(datetime.UTC)
                    db.commit()

    def on_retry(self, exc, task_id, args, kwargs, einfo):
        job_id = kwargs.get('job_id') or (args[0] if args else None)
        if job_id:
            with SessionLocal() as db:
                job = db.query(Job).filter(Job.id == job_id).first()
                if job:
                    job.retry_count += 1
                    # 将警告写入日志
                    log = JobLog(job_id=job_id, level="WARNING", message=f"Retrying task: {str(exc)}")
                    db.add(log)
                    db.commit()
```

---

#### 2.3.3 任务一：模拟向量处理

这里有两套重试机制：

- Celery 层：`autoretry_for` + `retry_backoff`，任务整体失败后重新入队重试。

- Tenacity 层：`call_external_service_safely` 内部对单次外部调用重试。

两层作用域不同：Tenacity 管「单次外部调用」，Celery 管「整个任务」。这是合理的分层重试。

```Python
# 任务一：模拟向量处理
@celery_app.task(
        name="process_vector_data",  # 显式任务名，和API层 apply_async 对应
        base=DatabaseTask, # 使用自定义基类，获得成功/失败/重试自动落库能力
        bind=True, # 注入self
        autoretry_for=(Exception,),  # celery层自动重试：捕获所有异常
        retry_backoff=True, # 重试间隔指数退避
        retry_kwargs={'max_retries': 3}
    )
def process_vector_data(self, job_id: str, vector_data: list[float], metadata: dict, duration: int = 10):
    """
    Simulates a long-running vector DB operation with progress updates and persistence.
    """
    # 1. 标记 RUNNING + 记录开始时间
    with SessionLocal() as db:
        job = db.query(Job).filter(Job.id == job_id).first()
        if job:
            job.status = JobStatus.RUNNING.value
            job.started_at = datetime.datetime.now(datetime.UTC)
            db.commit()

    log_to_db(job_id, "Task started processing.")

    # 2. 分步循环，模拟长时间处理
    total_steps = duration
    for i in range(total_steps):
        time.sleep(1)
        
        message = f'Processing chunk {i + 1}/{total_steps}...'
        # 3. 上报进度到 celery backend
        self.update_state(state='PROGRESS', meta={
            'current': i + 1,
            'total': total_steps,
            'message': message,
            'job_id': job_id
        })

        # 4. 每隔约 1/5 的步数，调用一次外部服务并写日志
        if i % max(1, total_steps // 5) == 0:
            log_to_db(job_id, message)
            try:
                result = call_external_service_safely(vector_data, metadata)
                log_to_db(job_id, f"External Service Success: {result['external_id']}")
            except pybreaker.CircuitBreakerError: # 熔断器跳闸，直接拒绝
                log_to_db(job_id, "External Service Skipped (Circuit Breaker OPEN)", level="WARNING")
            except Exception as e:
                log_to_db(job_id, f"External Service Failed after retries: {str(e)}", level="ERROR")
    
    log_to_db(job_id, "Task processing complete.")

    # 返回后会被 DatabaseTask.on_success 写入 result_payload
    return {
        "processed_vectors": len(vector_data),
        "status": "indexed",
        "metadata_processed": metadata
    }
```

---

#### 2.3.4 任务二：真实爬虫

```Python

# 任务二：真实爬虫
@celery_app.task(
        name="scrape_website", 
        base=DatabaseTask, 
        bind=True, 
        autoretry_for=(Exception,), 
        retry_backoff=True, 
        retry_kwargs={'max_retries': 3}
    )
def scrape_website(self, job_id: str, url: str):
    """
    Scrapes a website and extracts metadata.
    """
    with SessionLocal() as db:
        job = db.query(Job).filter(Job.id == job_id).first()
        if job:
            job.status = JobStatus.RUNNING.value
            job.started_at = datetime.datetime.now(datetime.UTC)

    log_to_db(job_id, f"Starting scrape for {url}")

    try:
        # Simulate some setup time
        time.sleep(1)
        self.update_state(state='PROGRESS', meta={'message': 'Connecting to site...', 'job_id': job_id})
        
        # 1. 发HTTP请求，带UA 和超时
        log_to_db(job_id, "Sending HTTP GET Request...")
        headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
        }
        response = requests.get(url, headers=headers, timeout=10)
        response.raise_for_status()
        
        # 2. 解析HTML
        self.update_state(state='PROGRESS', meta={'message': 'Parsing HTML...', 'job_id': job_id})
        log_to_db(job_id, "Parsing HTML content...")
        soup = BeautifulSoup(response.content, 'html.parser')
        
        # 模拟处理时间
        time.sleep(2)
        
        # 3. 提取 title / description / 统计 h1/links/images
        title = soup.title.string if soup.title else "No Title"
        description = "No description"
        meta_desc = soup.find("meta", attrs={"name": "description"})
        if meta_desc:
            description = meta_desc.get("content")
            
        h1_count = len(soup.find_all('h1'))
        links = len(soup.find_all('a'))
        images = len(soup.find_all('img'))
        
        result = {
            "url": url,
            "title": title,
            "description": description,
            "stats": {
                "h1_tags": h1_count,
                "links": links,
                "images": images
            }
        }
        
        log_to_db(job_id, "Scrape complete successfully.")
        return result

    except Exception as e:
        error_msg = f"Scrape failed: {str(e)}"
        log_to_db(job_id, error_msg, level="ERROR")
        # Explicitly fail the task state so the listener catches it
        self.update_state(state='FAILURE', meta={
            'exc_type': type(e).__name__,
            'exc_message': str(e),
            'job_id': job_id
        })
        raise e
```



总结下来：

`app/worker.py` 是这套长任务架构的执行核心：用自定义 `DatabaseTask` 基类在任务成功/失败/重试时自动把状态、结果、日志、重试次数写回 PostgreSQL（DB 为唯一真相源），用 Tenacity 指数退避重试 + PyBreaker 熔断给外部调用加弹性，用 `self.update_state(PROGRESS)` 分步上报进度支撑 SSE 实时推送，并提供了「模拟向量处理」和「真实网页爬虫」两个任务——每个任务都遵循「标记 RUNNING → 分步处理 + 日志 + 进度上报 → 失败时双写状态再抛出」的完整生命周期。

---

### 2.4 `app/core/celery_app.py`

这是整个项目的 Celery 应用实例定义文件，负责创建 `celery_app`、配置序列化/时区/可靠性关键参数，并可选地接入 OpenTelemetry 追踪。它是 API 层（`main.py`、`endpoints/tasks.py`）和 Worker 层。

#### 2.4.1 条件性初始化 OpenTelemetry

```Python
if os.getenv("OTEL_SERVICE_NAME") == "worker-service":
    init_tracer("worker-service")
    instrument_celery(None)
```

这个 `celery_app.py` 文件会被两端导入：

- API 进程导入它，是为了用 `celery_app.send_task(...)` / `apply_async(...)` 投递任务。

- Worker 进程导入它，是为了拿到 Celery 实例来执行任务。

但只有 Worker 需要在这里初始化 worker-service 的追踪；API 侧在 `main.py` 里已经用 `init_tracer("api-service")` 初始化过了，不应重复初始化。

#### 2.4.2 可靠性配置

```Python
任务投递 → Redis 队列
                │
          worker 取走（消息变 in-flight，visibility_timeout=3600 开始计时）
                │
     ┌──────────┴───────────┐
     │                      │
  正常执行完            执行中崩溃/被杀
     │                      │
   ACK（task_acks_late=True 才在执行后才 ACK）   未 ACK
     │                      │
  消息删除                task_reject_on_worker_lost=True → 立即 re-queue
                          或 visibility_timeout 到期 → 自动 re-queue
                                  │
                              任务重试（可能重复，故需幂等）
```

### 2.5 `app/core/database.py`

这个文件为同一个 PostgreSQL 数据库同时提供两套引擎：一套 异步（给 FastAPI 用）、一套 同步（给 Celery Worker 用），并定义了 ORM 基类、依赖注入函数和建表函数。

```Python
同一个 PostgreSQL 数据库
                            ▲
              ┌─────────────┴─────────────┐
              │                           │
   ┌──────────┴──────────┐    ┌───────────┴───────────┐
   │  FastAPI (异步)      │    │  Celery Worker (同步)  │
   │  engine + asyncpg   │    │  sync_engine + psycopg2│
   │  AsyncSessionLocal  │    │  SessionLocal          │
   │  await db.execute   │    │  db.query / db.execute │
   └─────────────────────┘    └───────────────────────┘
              │                           │
              └────────── 共享 ───────────┘
                    Base / models（同一套 ORM）
```

```Python
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from sqlalchemy.orm import sessionmaker, declarative_base
from sqlalchemy import create_engine
from app.core.config import settings

# Async for FastAPI
engine = create_async_engine(settings.DATABASE_URL, echo=False) # 异步驱动 URL
# 构建会话工厂
AsyncSessionLocal = sessionmaker(
    engine, class_=AsyncSession, expire_on_commit=False
)

# Sync for Celery
sync_engine = create_engine(settings.SYNC_DATABASE_URL, echo=False) # 同步驱动 URL
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=sync_engine)

Base = declarative_base() # 所有 ORM 模型（Job、JobLog 等）都继承它

async def get_db():
    # 每个请求开一个会话，请求结束自动关闭
    async with AsyncSessionLocal() as session:
        yield session # 把会话交给路由函数使用

async def init_db():
    # 开启一个事务性连接，退出时自动 commit
    async with engine.begin() as conn:
        # 根据 metadata 里登记的所有表，创建尚不存在的表
        await conn.run_sync(Base.metadata.create_all)

```

`app/core/database.py` 为同一个 PostgreSQL 配置了双引擎：`engine`（asyncpg 异步，配 `AsyncSessionLocal`，供 FastAPI 的 `get_db` 注入使用）和 `sync_engine`（psycopg2 同步，配 `SessionLocal`，供 Celery Worker 的同步任务写状态/日志使用），二者共享同一个 `Base` 和 ORM 模型，并用 `run_sync` 在启动时安全建表

---

### 2.6 `app/core/telemetry.py`

这是 `long-running-api-demo` 项目的 OpenTelemetry 可观测性模块，负责初始化分布式追踪（tracing），把 trace 数据通过 OTLP/gRPC 导出到 Jaeger，并给 FastAPI、Celery、requests 做自动插桩。在 Jaeger UI 里可以看到「API → Redis → Worker → 外部站点」的完整调用链。

一个分布式系统（比如你的 FastAPI + Celery + Redis + PostgreSQL）出问题时，你通常想知道：

- 一个用户请求经过了哪些服务？每步花了多久？

- 哪个环节慢了？哪个环节报错了？

- Worker 执行任务时调用了哪个外部接口？耗时多少？

传统日志只能在某处打印一行，但串不起一条完整链路。分布式追踪（Distributed Tracing）就是为此而生：它把一次请求在多个服务、多个组件里的所有操作串在一起。

#### 2.6.1 Span（跨度）

代表一次完整操作的记录。一个 span 记录：

- 操作名称（如 `GET /tasks`、`scrape_website`、`SELECT jobs`、`HTTP GET `）

- 开始时间和持续时长

- 状态（成功/失败、状态码、错误信息）

- 属性/标签（如 http.method、db.statement、url）

- 父子关系（这个操作是被谁触发的）

多个span串成一条trace：

```Python
Trace（一次 POST /tasks 请求）
└── Span 1: [api-service] POST /tasks            (总耗时 1.2s)
    ├── Span 2: [api-service] INSERT jobs 到 DB     (5ms)
    ├── Span 3: [api-service] send_task 到 Redis    (2ms)
    └── Span 4: [worker-service] scrape_website    (2.5s，跨进程)
        ├── Span 5: [worker-service] HTTP GET wikipedia  (1.8s)
        └── Span 6: [worker-service] UPDATE job 状态     (3ms)
```

在 Jaeger UI 里，这就是一条瀑布图：你能直观看到哪一段最耗时。

#### 2.6.2 插桩

就是在代码里自动或手动地埋点，让程序在运行时产生 Span。

插桩是产生 Span 的手段，Span 是追踪的基本单元，一堆 Span 串成 Trace，Trace 让你看清分布式系统里一次请求的全貌。

#### 2.6.3 需要 OpenTelemry的场景

在本项目中：

```Python
┌─────────────────────────────────────────────────────────────┐
│ 进程启动                                                     │
│   init_tracer("api-service"/"worker-service")               │
│     ├─ 读 OTEL_EXPORTER_OTLP_ENDPOINT（没有则全部跳过）       │
│     ├─ 建 Resource(service.name)                            │
│     ├─ 设全局 TracerProvider                                 │
│     └─ 挂 BatchSpanProcessor → OTLPSpanExporter → Jaeger:4317│
│                                                             │
│   instrument_fastapi(app)  → 每个 HTTP 请求自动生成 span      │
│   instrument_celery(None)  → 每个 Celery 任务自动生成 span    │
│                             + requests 出站调用自动生成 span  │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
                    Jaeger (OTLP 接收 → 存储 → UI 展示)
```

### `2.7 app/models/job.py`

这是项目的数据库表结构定义，用 SQLAlchemy ORM 声明了 `jobs`（任务主表）和 `job_logs`（任务日志表）两张表，以及任务状态枚举。它对应前面 API 层和 Worker 层反复操作的 `Job`、`JobLog`、`JobStatus`——API 创建/查询它，Worker 更新它，DB 是任务状态的唯一真相源。

```Python
API 创建任务 → INSERT jobs (status=PENDING, input_payload)
                    │
Worker 开始    → UPDATE jobs (status=RUNNING, started_at)
                    │
执行中         → INSERT job_logs (进度日志)
                    │
成功/失败/取消 → UPDATE jobs (status, result_payload, completed_at)
               → INSERT job_logs (结果/错误日志)
```

```Python
"""
SQLAlchemy Data Models.
Defines the database schema for Jobs and Logs.
"""
from sqlalchemy import Column, String, Integer, DateTime, Text, JSON, ForeignKey, Enum
from sqlalchemy import Mapped, mapped_column
from sqlalchemy.orm import relationship
from app.core.database import Base
import uuid
import datetime
from enum import StrEnum
import time

class JobStatus(StrEnum):
    """
    Enum representing the lifecycle states of a background job.
    """
    PENDING = "PENDING"     # 已建库，等待worker
    RUNNING = "RUNNING"     # Worker已经取走
    SUCCESS = "SUCCESS"     # Task 成功完成
    FAILED = "FAILED"       # Task 抛异常
    CANCELLED = "CANCELLED" # 用户取消task

# 主表
class Job(Base):
    """
    Database model for a Background Job.
    Acts as the single source of truth for task status, inputs, and results.
    """
    __tablename__ = "jobs"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    status: Mapped[str] = mapped_column(String, default=JobStatus.PENDING.value)
    input_payload: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    result_payload: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    retry_count: Mapped[int] = mapped_column(Integer, default=0)

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(UTC))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    logs: Mapped[list["JobLog"]] = relationship(back_populates="job", cascade="all, delete-orphan")

# 日志表
class JobLog(Base):
    """
    Detailed log entry for a specific job.
    Used to provide granular progress updates and error details to the user.
    """
    __tablename__ = "job_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), index=True)  # ← 加索引
    level: Mapped[str] = mapped_column(String, default="INFO")
    message: Mapped[str] = mapped_column(Text)
    timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    job: Mapped["Job"] = relationship(back_populates="logs")

```

### 2.8 沿着请求流程再顺一遍代码

我们沿着一次请求的流程来阅读代码：

#### 2.8.1 第一步：API如何启动

`app/main.py` 创建 `FastAPI`，把 `app/api/router.py` 中的路由注册进来。它还挂载 `/static`，使首页能够加载静态内容；启动事件调用 `init_db()` 创建缺失的表。

`docker-compose.yml` 中的 `api` 服务执行 `uvicorn app.main:app`；主机的 `8001` 端口映射到容器内的 `8000`。

#### 2.8.2 第二步：请求数据如何被校验

`app/schemas/job.py` 中的 `TaskCreate` 定义了任务类型、`vector_data`、`metadata`、`duration`、`url`。FastAPI 在调用提交函数之前，先用这个模型解析请求体。

`TaskResponse` 表示提交成功的简短响应；`TaskStatusResponse` 表示查询时返回的完整任务记录；`LogEntry` 对应数据库中的单条任务日志。

#### 2.8.3 第三步：提交任务分为“写库”和“入队”

`app/api/endpoints/tasks.py` 的 `POST /tasks`：

1. 根据请求体创建 `Job`，状态为 `PENDING`。

2. 提交数据库事务并取回生成的 ID。

3. 根据 `task_type` 选择 Celery 任务。

4. 使用同一个 Job ID 作为 Celery 的 `task_id`。

5. 返回 `202 Accepted` 和任务 ID。

同一个 ID 贯穿数据库记录、Celery 任务、查询接口和 SSE。



#### 2.8.4 第四步：数据库为什么有两种 session

`app/core/database.py` 同时创建：

- **异步 Engine 与 ****`AsyncSessionLocal`**：给 FastAPI 的 `async def` 路由使用，通过 `get_db()` 的 `yield` 为请求提供会话。

- **同步 Engine 与 ****`SessionLocal`**：给普通同步函数形式的 Celery 任务使用。

`app/models/job.py` 定义 `Job` 表保存状态、输入、结果、重试次数和时间；`JobLog` 表保存某个任务的执行日志。`Job.logs` 与 `JobLog.job` 形成一对多关系。

查询详情时，`tasks.py` 使用 `selectinload(Job.logs)` 显式预加载日志。

#### 2.8.5 第五步：Worker 如何执行和更新状态

`app/core/celery_app.py` 创建 Celery 实例，Broker 和 Result Backend 都指向 Redis；`include=["app.worker"]` 让 Worker 启动时注册任务。它还启用了 `task_acks_late`、`task_reject_on_worker_lost` 等选项，用来讨论任务至少一次投递和重复执行的问题。

`app/worker.py` 中：

- `process_vector_data()` 和 `scrape_website()` 是实际的 Celery 任务。

- 执行开始时把 PostgreSQL 中的任务状态改为 `RUNNING`。

- 执行期间通过 `self.update_state(state="PROGRESS", meta=...)` 将临时进度写到 Celery Result Backend。

- `log_to_db()` 把过程说明写入 `JobLog`。

- 自定义 `DatabaseTask` 的 `on_success()`、`on_failure()`、`on_retry()` 分别处理最终结果、错误和重试记录。

这里要特别区分两类数据：

#### 2.8.6 SSE 如何把进度推送到页面

`GET /tasks/{task_id}/stream` 在 `tasks.py` 中返回 `StreamingResponse`。它的异步生成器每秒读取一次 Celery `AsyncResult`，组装成：

```Plain Text
data: {"task_id":"...","status":"PROGRESS","result":{"current":2,"total":10}}
```

浏览器页面的 `streamStatus()` 使用 `EventSource` 接收事件，依据 `current / total` 更新进度条，收到 `SUCCESS` 或 `FAILURE` 后关闭连接。

这里有一个重要的工程判断：**浏览器到 FastAPI 是 SSE；FastAPI 到 Redis 仍是每秒轮询**。这个实现能让前端实时显示，但 Redis 并没有主动向 FastAPI 推送事件。

Redis 本身有主动推送能力（Pub/Sub 发布订阅、Streams 流），但这个实现没用。它用的是：

```Python
celery_app.AsyncResult(task_id)   *# 每次都是一次 GET 查询*
```

前端看到的实时，是 FastAPI 用「每秒轮询 Redis」+「SSE 推浏览器」拼出来的；Redis 这一环是纯被动的拉取，不存在事件推送。

本项目不采用redis实时推送是因为如果 FastAPI 在任务执行中途重启，Pub/Sub 会丢失期间的消息，SSE 客户端可能永远等不到“完成”事件。如果你的任务状态必须绝对可靠地送达前端，Streams 比 Pub/Sub 更合适（Worker 写 Stream，FastAPI 从 Stream 读，支持断点续读和历史回放）。

#### 2.8.7 可观测性和模拟依赖

- `app/core/telemetry.py`：配置 OpenTelemetry，把 API、Celery、HTTP 客户端的调用信息送往 Jaeger。先理解“一个请求如何跨 API 和 Worker 定位耗时”，不必一开始研究每个追踪类。

- `app/services/mock_external.py`：用随机延迟和随机失败模拟外部依赖，让 `worker.py` 中的 Tenacity 重试和 PyBreaker 熔断逻辑有可观察的场景。

### 2.9 系统梳理

建议分四轮，每轮画出调用链，而不是逐行从头读到尾：

1. DB ↔ Redis ↔ Worker 三者的关系与交互

2. **提交和持久化**：只读 `TaskCreate → POST /tasks → Job → PostgreSQL`。自己解释为何要先生成任务 ID。

3. **异步执行**：读 `celery_app → process_vector_data → DatabaseTask`。画出 `PENDING → RUNNING → SUCCESS/FAILED`，标注每一步写入哪里。

4. **实时展示**：读 `update_state → AsyncResult → StreamingResponse → EventSource`。亲自区分 Redis 轮询和 SSE 推送。

5. **故障场景**：分别假设 Redis 不可用、Worker 中途退出、外部服务连续失败、用户取消任务，预测数据库、Redis 和页面各会显示什么，再回代码验证。

#### 2.9.1 DB ↔ Redis ↔ Worker

PostgreSQL 是最终状态与历史的真实来源，Redis 是实时缓存进度，Worker 是执行任务并双写回Redis和DB。三者通过同一个 `job_id` 串联，各司其职又互相补位。

```Bash
┌─────────────────────────────────────┐
                    │           PostgreSQL（真相源）        │
                    │  jobs: status/input/result/时间/重试  │
                    │  job_logs: 过程日志（永久）            │
                    └──────────────▲──────────────────────┘
                                   │ 同步写（Worker）/ 异步读（API）
                                   │
   ┌──────────┐   投递任务   ┌─────┴──────┐   取任务   ┌──────────────┐
   │  FastAPI  │───────────►│ Redis db0   │──────────►│    Worker     │
   │  (API)    │            │ (队列 broker)│           │  (执行者)     │
   └────┬─────┘            └────────────┘           └──────┬───────┘
        │                                                    │
        │ 读实时进度（SSE 轮询）              update_state 写进度 │
        ▼                                                    ▼
   ┌─────────────────────────────────────────────────────────────┐
   │                  Redis db1（backend：进度/结果缓存）           │
   │        PROGRESS meta / 最终状态（会过期，临时）                │
   └─────────────────────────────────────────────────────────────┘

   读 DB ──► GET /tasks、/logs（历史、详情、列表）
   读 Redis ─► GET /tasks/{id}/stream（实时进度）
```

从一次任务的完整生命周期看三者的交互：

```Plain Text
① API 创建任务
   写 DB: jobs(PENDING, input_payload)          ──► PostgreSQL
   写 Redis db0: 任务消息(task_id=job_id)        ──► Redis（队列）

② Worker 取任务
   读 Redis db0: 取消息                          ◄── Redis（队列）
   写 DB: jobs.status=RUNNING, started_at        ──► PostgreSQL

③ 执行中
   写 Redis db1: update_state(PROGRESS, meta)    ──► Redis（backend）
   写 DB: job_logs(进度日志)                     ──► PostgreSQL

④ 执行结束
   写 DB: jobs(SUCCESS/FAILED, result_payload)   ──► PostgreSQL
   写 Redis db1: 最终状态 + 结果                  ──► Redis（backend）
   （由 DatabaseTask 的 on_success/on_failure 双写）

⑤ 前端查询
   读 DB: GET /tasks/{id}（详情+日志）            ◄── PostgreSQL
   读 Redis db1: GET /tasks/{id}/stream（实时）  ◄── Redis（backend）
```

---

#### 2.9.2 提交和持久化

```Python
浏览器
  │  POST /tasks  {task_type, vector_data, metadata, duration}
  ▼
TaskCreate (schemas/job.py)          ← Pydantic 校验请求体
  │  payload.model_dump()
  ▼
POST /tasks (api/endpoints/tasks.py)
  │  ① new_job = Job(input_payload=..., status=PENDING)
  │  ② db.add → await db.commit → await db.refresh(new_job)
  ▼
PostgreSQL  jobs 表
  │  返回 new_job.id（UUID 主键）
  ▼
  │  ③ celery_app.send_task / process_vector_data.apply_async(
  │        args=[new_job.id, ...], task_id=new_job.id)
  ▼
Redis db0（broker 队列）             ← 任务消息入队
  │
  ▼
API 返回 202 {task_id: new_job.id, status: "Processing"}
```

关键设计是先生成任务ID：`task_id = new_job.id`:

```Python
new_job = Job(...)                       # ① DB 生成 UUID 主键
await db.commit(); await db.refresh()    #    拿到 new_job.id
task_id = new_job.id                     # ② 作为 Celery task_id
celery_app.send_task(..., task_id=new_job.id)   # 写入 Redis db0
```

先生成任务ID 有三点考虑：

- API必须立即返回task_id：客户端拿它去轮询查询，所以ID 必须在返回前就确定下来，如果等worker执行完才生成，API就无法即时响应

- ID要贯穿三方：new_job.id同时作为PostgreSQL主键查任务详情；作为 celery task_id 查 AynscResult 状态；作为

以一个例子来看：

假设 API 创建了一个 Job，DB 生成的 UUID 是：

```Plain Text
new_job.id = "a1b2c3d4-0000-1111-2222-333344445555"
```

---

#### 2.9.3 异步执行

```Plain Text
Worker 进程
  │  从 Redis db0 取任务消息（task_id = job_id）
  ▼
process_vector_data (worker.py)
  │  ① SessionLocal → job.status = RUNNING, started_at = now
  │  ② log_to_db("Task started processing.")
  ▼
循环 duration 次：
  │  ③ time.sleep(1)
  │  ④ self.update_state(PROGRESS, {current, total, message, job_id})
  │  ⑤ 每 ~1/5 进度：call_external_service_safely()
  │       └─ Tenacity 重试 + PyBreaker 熔断
  │  ⑥ log_to_db(进度消息)
  ▼
任务成功 return {...}
  │  ⑦ DatabaseTask.on_success(retval, ...)
  │       job.status=SUCCESS, result_payload=retval, completed_at=now
  ▼
Worker 双回写：PostgreSQL 更新 + Redis db1（Celery backend 结果）
```

状态流转与写入位置：

```Plain Text
PENDING ──────────────────────────────────────────────┐
  │  (API 创建时写入 PostgreSQL)                        │
  ▼                                                    │
RUNNING ───────────────────────────────────────────────┤
  │  (worker 取到任务，写 PostgreSQL: status=RUNNING,    │
  │   started_at)                                      │
  ▼                                                    │
循环中：                                               │
  ├─ update_state(PROGRESS) ──→ 写 Redis db1（meta）   │
  ├─ log_to_db(...)         ──→ 写 PostgreSQL job_logs │
  └─ 外部调用成功/熔断/失败  ──→ 写 PostgreSQL job_logs │
  │                                                    │
  ├── 成功 ──→ on_success ──→ PostgreSQL: SUCCESS + result_payload
  │                          + Redis db1: SUCCESS 结果
  │
  ├── 异常 ──→ on_failure ──→ PostgreSQL: FAILED + ERROR 日志
  │                          + Redis db1: FAILURE
  │
  └── 重试 ──→ on_retry   ──→ PostgreSQL: retry_count+=1 + WARNING 日志
```

`PROGRESS` 状态只写 Redis backend，不写 PostgreSQL。而`SUCCESS`/`FAILED` 是双写（DB 和 Redis ）。这解释了为什么实时进度要从 Redis 读，最终结果/历史从 DB 读——因为两者数据源不同。

---

#### 2.9.4 实时展示

```Bash
浏览器 EventSource
  │  GET /tasks/{id}/stream
  ▼
stream_task_status (api/endpoints/tasks.py)
  │  StreamingResponse(event_generator(), media_type="text/event-stream")
  ▼
event_generator() 循环：
  │  ① celery_app.AsyncResult(task_id)
  │       └─ 读 Redis db1（Celery backend 的状态/meta）
  │  ② 构造 data = {task_id, status, result}
  │  ③ yield f"data: {json.dumps(data)}\n\n"
  │  ④ if task_result.ready(): break
  │  ⑤ await asyncio.sleep(1)
  ▼
浏览器 EventSource.onmessage 收到事件
  │  更新进度条 / 状态文本
```

```Plain Text
浏览器 ←─SSE 推送─ FastAPI ←─每秒轮询─ Redis
         (push)              (pull)
```

---

## 3、项目测试运行

按 **启动服务 → 提交任务 → 查看实时进度 → 查询数据库 → 重启验证** 的顺序测试。

这个项目用 FastAPI 接收长时间任务，Redis 传递任务，Celery Worker 在后台执行，PostgreSQL 保存任务状态、结果和日志，并通过 SSE 将实时进度推送到网页，另外用 Flower 观察任务执行、Jaeger 查看请求追踪。完整体验时，先在项目目录执行 `docker compose up -d --build`，打开 `http://127.0.0.1:8001/`，选择 Vector Processing、填写时长并提交：应立即出现任务 ID，页面进度条逐步增长，最终显示 `SUCCESS` 和处理结果；同时在 Worker 日志中观察任务被领取和完成，在 Flower 中找到对应任务，在 Jaeger 中查看相关追踪；随后通过 `/docs` 的 `GET /tasks/{task_id}` 查询状态、结果和日志，再执行 `docker compose down`、`docker compose up -d`，使用同一 ID 仍能查询，便验证了数据库持久化；最后可选择 Web Scraper 提交一个允许抓取的网站，观察网页标题、链接数量等结果，从而体验实际外部 HTTP 请求的后台处理流程。

---

### 3.1 构建并启动

严格上来说没有必要在本地pip install相关依赖，因为我们的运行是在docker容器内，是一个独立隔离的环境，这个环境在 Dockerfile中已经声明：

```Plain Text
FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
```

因此直接构建docker并启动即可：

```Plain Text
cd D:\项目\long-running-api-demo
docker compose up -d --build
docker compose ps -a
```

![Image](assets/images/2503629b6c/image-01.png)

![Image](assets/images/2503629b6c/image-02.png)

---

### 3.2 打开页面并提交任务

各个接口对应的访问地址如下：

打开 127.0.0.1:8000/发现缺失“无法访问”。

![Image](assets/images/2503629b6c/image-03.png)

去日志排查错误：

```Plain Text
docker ps -a --filter name=backend_p2-main
```

![Image](assets/images/2503629b6c/image-04.png)

再查找 API报错：

```Plain Text
docker logs --tail=200 backend_p2-main-api-1
```

![Image](assets/images/2503629b6c/image-05.png)

报错说明API 容器缺少 `greenlet`，导致应用在导入数据库模块时启动失败。 SQLAlchemy 的异步功能需要这个依赖，官方推荐通过 `sqlalchemy[asyncio]` 一起安装。

同时再查看下worker的日志：

```Plain Text
docker compose logs --tail=50 worker
```

![Image](assets/images/2503629b6c/image-06.png)

显示`pkg_resources`未安装，`pkg_resources` 原本由 `setuptools` 提供，但 **setuptools 从 82.0.0 起已将它移除**。因此，可能是容器未安装 setuptools，也可能是安装的版本过新。

因此在 requirements.txt 中修改两处：

```Plain Text
sqlalchemy[asyncio]>=2.0,<3.0
setuptools>=70,<82
```

然后重新构建：

```Plain Text
docker compose up -d --build api worker
```

![Image](assets/images/2503629b6c/image-07.png)

查看api和worker的日志：

```Plain Text
docker compose logs --tail=100 api worker
```

![Image](assets/images/2503629b6c/image-08.png)

![Image](assets/images/2503629b6c/image-09.png)

API 出现 `Application startup complete`，Worker 出现 `celery@... ready.`。说明 API 和 Worker重构成功。

同时：127.0.0.1:8001可以正常打开：

![Image](assets/images/2503629b6c/image-10.png)

先在演示页面选择 **Vector Processing**，时长填 `15`，点击 **Submit Task**。弹出如下报错：

![Image](assets/images/2503629b6c/image-11.png)

从浏览器界面的开发者界面和api的日志排查问题：

![Image](assets/images/2503629b6c/image-12.png)

![Image](assets/images/2503629b6c/image-13.png)

**`500`**** 已定位：旧版 OpenTelemetry 的 FastAPI 插桩组件，无法处理新版 FastAPI 的路由结构。** 官方仓库记录了相同错误：FastAPI 从 `0.137.0` 开始引入 `_IncludedRouter`，旧组件仍直接读取它的 `.path`，因此抛出异常。因此需要使 fastapi版本与 opentelemery适配。相比于 回退 fastapi版本，升级 OpenTelemetry更合适：

![Image](assets/images/2503629b6c/image-14.png)

再重新构建：

```Plain Text
docker compose up -d --build api worker
```

重新构建后：

![Image](assets/images/2503629b6c/image-15.png)

出现任务卡片，显示任务 ID；随后进度条逐步变化，最终显示 `SUCCESS`

![Image](assets/images/2503629b6c/image-16.png)

展开卡片，可以查看请求参数和结果。

![Image](assets/images/2503629b6c/image-17.png)



![Image](assets/images/2503629b6c/image-18.png)

![Image](assets/images/2503629b6c/image-19.png)

![Image](assets/images/2503629b6c/image-20.png)

**当前的输出说明 API 和 Worker 的追踪数据都已经成功上报到 Jaeger，并且可以查询到。**

> - **Trace（链路）**：一次被追踪操作的执行过程，可以跨越多个服务。
> 
> - **Span（跨度）**：链路中的一个工作单元，记录操作名称、开始时间、耗时等。一个 Trace 可以包含多个 Span
> 
> 

下一步建议检查，是否能看到类似下面的关联：

```Plain Text
POST /tasks
    └── 发布 Celery 任务
          └── Worker 执行 process_vector_data
```

同一条 Trace 可以跨越多个服务，通过 Span 之间的关系展示执行路径。

具体操作：

1. 选择 `api-service`，找到刚才提交任务对应的 **`POST /tasks`**。

2. 点击进入详情。

![Image](assets/images/2503629b6c/image-21.png)

查看这条 Trace 没有同时包含 `api-service` 和 `worker-service` 的 Span。

要让 **`POST /tasks`**** 和 Worker 执行出现在同一条 Trace**，需要让 API 在发布 Celery 消息时也启用 Celery 插桩。

修改后重启 api服务

```Plain Text
docker compose restart api
```

![Image](assets/images/2503629b6c/image-22.png)

---

### 3.3 查询状态与持久化数据

在 127.0.0.1.8001/docs 中测试 POST /tasks接口。

```JSON
{
  "task_type": "vector_processing",
  "vector_data": [0.1, 0.2, 0.3],
  "metadata": {"source": "manual_test"},
  "duration": 15
}
```

![Image](assets/images/2503629b6c/image-23.png)

在同一个 `/docs` 页面中：

1. 展开 **`GET /tasks/{task_id}`****，输入POST的ID **

```Plain Text
4d51be2d-145d-493f-a256-628634eacf45
```

执行后，它读取 PostgreSQL；执行中应能查到 `RUNNING`，完成后应查到 `SUCCESS`：

![Image](assets/images/2503629b6c/image-24.png)

也可以直接查询数据库：

```Plain Text
docker compose exec postgres psql -U user -d app -c "SELECT id, status, retry_count, created_at, completed_at FROM jobs ORDER BY created_at DESC LIMIT 5;"
```

![Image](assets/images/2503629b6c/image-25.png)

---

### 3.4 验证重启后仍能查询

```Plain Text
docker compose restart
```

然后再次用**同一个任务 ID**调用 `GET /tasks/{task_id}`。

![Image](assets/images/2503629b6c/image-26.png)

可以观察到和之前相同的任务状态和任务结果





