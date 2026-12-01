# 后端开发中期项目扩展-fastapi-celery-261130-261201

## 项目一：fastapi-celery

https://github.com/testdrivenio/fastapi-celery

由于项目版本较老，一些依赖更新重构后的项目地址在：https://github.com/daviddou2023/backend_p1

## 1、项目结构

宏观流程

```Python
浏览器点击任务按钮
  → POST /tasks
  → FastAPI 调用 Celery 任务的 delay()
  → Redis Broker 暂存任务消息
  → Celery Worker 取出并执行任务
  → Worker 把任务状态和结果写入 Redis Backend
  → 浏览器每隔 1 秒调用 GET /tasks/{task_id}
  → FastAPI 从 Backend 读取状态并返回
```

项目目录结构：

```Python
fastapi-celery/
├── .gitignore
├── LICENSE
├── README.md
├── docker-compose.yml # 把 Web、Worker、Redis 和 Flower 组合启动
└── project/
    ├── Dockerfile
    ├── main.py # FastAPI 应用入口和提供 web界面
    ├── worker.py # 定义 celery实例并配置 redis作为 broker和backend
    ├── requirements.txt
    ├── static/ # 实现简单网页
    │   ├── main.css
    │   └── main.js
    ├── templates/ # 实现简单网页
    │   ├── _base.html
    │   ├── footer.html
    │   └── home.html
    └── tests/
        ├── __init__.py
        ├── conftest.py
        └── test_tasks.py
```

## 2、项目关键代码

### `docker-compose.yml`

它定义了四个服务：

- web：启动uvicorn，容器端口 8000 映射本机 8004

    ```YAML
    web:
        build: ./project
        ports:
          - 8004:8000
        command: uvicorn main:app --host 0.0.0.0 --reload
        volumes:
          - ./project:/usr/src/app
        environment:
          - CELERY_BROKER_URL=redis://redis:6379/0
          - CELERY_RESULT_BACKEND=redis://redis:6379/0
        depends_on:
          - redis
    ```

- worker：启动celery worker，执行 worker 中注册的任务

    ```Bash
    worker:
        build: ./project
        command: celery -A worker.celery worker --loglevel=info --logfile=logs/celery.log
        volumes:
          - ./project:/usr/src/app
        environment:
          - CELERY_BROKER_URL=redis://redis:6379/0
          - CELERY_RESULT_BACKEND=redis://redis:6379/0
        depends_on:
          - web
          - redis
    ```

- redis：同时作为消息代理（broker）和结果后端（backend）

    ```Python
    redis:
        image: redis:7
    ```

- dashboard：启动flower，提供celery任务监控页面，本机端口 5556.

    ```YAML
    dashboard:
        build: ./project
        command: celery --broker=redis://redis:6379/0 flower --port=5555
        ports:
          - 5556:5555
        environment:
          - CELERY_BROKER_URL=redis://redis:6379/0
          - CELERY_RESULT_BACKEND=redis://redis:6379/0
        depends_on:
          - web
          - redis
          - worker
    ```

### `project/worker.py`

这个文件创建 Celery 应用，并定义 `create_task`，它和之前项目里 `app/celery_app.py` + `app/tasks.py` 是同一类东西，只是把两件事合在了一个文件里。

这个文件在项目中的位置是：

```Python
project/worker.py ──定义──> celery 实例 + create_task 任务
        │
        ├── 被 FastAPI (main.py) 导入 → 用 create_task.delay(...) 投递任务
        └── 被 Worker 启动命令导入 → celery -A project.worker worker 执行任务
```

先来看`project/worker.py`：

```Python
import os
import time

from celery import Celery

# 这里是用当前模块名（worker）作为应用名创建实例
celery = Celery(__name__)
# 在这里再传参，优先读环境变量（配置文件里写），读不到就用默认值
celery.conf.broker_url = os.environ.get("CELERY_BROKER_URL", "redis://localhost:6379")
celery.conf.result_backend = os.environ.get("CELERY_RESULT_BACKEND", "redis://localhost:6379")

# 显示指定任务注册名，便于跨进程（Web 与 Worker 是不同进程）按名匹配任务。
@celery.task(name="create_task")
def create_task(task_type):
    # 同步阻塞，worker进程在睡眠期间被这个任务独占
    time.sleep(int(task_type) * 10)
    return True

```

### `project/main.py`

这是 `fastapi-celery` 项目的 FastAPI 应用入口，负责：提供页面（首页 + 静态资源）、投递异步任务、查询任务状态。它和之前看的 `worker.py` 是一对搭档——`worker.py` 定义任务，`main.py` 投递和查询任务。

用 Jinja2 提供带静态资源的首页，`POST /tasks` 通过 `create_task.delay()` 把任务丢进 Redis 队列并返回 201 + task_id，`GET /tasks/{task_id}` 用 `AsyncResult` 从 Redis 读回状态与结果——它与 `worker.py` 共享同一个任务注册和 Redis 配置，构成「投递 → 执行 → 查询」的完整闭环。

![Image](assets/images/9aab7f5d3d/image-01.png)

需要定义三个路由函数：

- `GET /`：渲染主页模板。

- `POST /tasks`：读取 JSON 中的 `type`，调用 `create_task.delay()`，立即返回 Celery 生成的 `task_id`。

- `GET /tasks/{task_id}`：根据任务 ID 查询 Celery 状态和结果。

```Python
from celery.result import AsyncResult
from fastapi import Body, FastAPI, Form, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

# 导入模块时会执行@celery.task装饰器,把任务注册到celery实例。
from worker import create_task

app = FastAPI()
# 把容器内的 static/目录挂载到 URL路径 /static
app.mount("/static", StaticFiles(directory="static"), name="static")
# 对应目录中的 home.html、_base.html
templates = Jinja2Templates(directory="templates")

@app.get("/")
def home(request: Request):
    return templates.TemplateResponse("home.html", context={"request": request})

@app.post("/tasks", status_code=201) # 201表示资源已创建
def run_task(payload = Body(...)): # 从请求体解析 JSON
    task_type = payload["type"]
    # 把任务消息写入 redis broker，立即返回 AsyncResult，不阻塞
    task = create_task.delay(int(task_type))
    return JSONResponse({"task_id": task.id}) # ID是celery生成的UUID，作为客户端后续查询的凭证

@app.get("/tasks/{task_id}")
def get_status(task_id):
    task_result = create_task.AsyncResult(task_id)
    result = {
        "task_id": task_id,
        "task_status": task_result.status,
        "task_result": task_result.result
    }
    return JSONResponse(result)

```

## 3、项目测试运行

### 3.1 构建并启动服务

```Plain Text
docker compose up -d --build
```

![Image](assets/images/9aab7f5d3d/image-02.png)

![Image](assets/images/9aab7f5d3d/image-03.png)

查看服务状态：

```Plain Text
docker compose ps
```

![Image](assets/images/9aab7f5d3d/image-04.png)

---

### 3.2 测试结果

浏览器访问：

```Plain Text
http://127.0.0.1:8004
```

项目主页端口是 `8004`，不是 `8000`。

打开发现：

![Image](assets/images/9aab7f5d3d/image-05.png)

使用

```JSON
docker compose logs --tail=100 web
```

指令查看日志：

![Image](assets/images/9aab7f5d3d/image-06.png)

找到问题：`project/main.py` 中新版 `Jinja2Templates.TemplateResponse()` 的参数用法变了，而首页仍按旧写法调用

![Image](assets/images/9aab7f5d3d/image-07.png)

---

#### 3.2.1 测试单次点击 Short按钮

打开 `http://127.0.0.1:8004`，页面上有 **Short、Medium、Long** 三个按钮。建议先点 **Short**，它会提交一个约 10 秒的模拟任务。

点击后观察下方 **Task Status** 表格：页面会拿到 `task_id`，然后每隔约 1 秒查询一次。你通常会先看到 `PENDING`，任务完成后看到 `SUCCESS`，结果为 `true`。再试 **Medium** 或 **Long**，可以更清楚地观察等待过程。这个页面用的是**定时轮询**，并非 SSE；每次查询还会新增一行，所以同一个任务 ID 出现多行是当前示例的页面行为。

同时打开 `http://127.0.0.1:5556` 的 **Flower** 页面，观察 Worker 和任务记录。你可以对照主页的 `task_id`，看任务何时被接收、何时成功。当前代码没有启用 `task_track_started`，所以**不一定会看到 ****`STARTED`**；看到 `PENDING → SUCCESS` 就符合这个项目目前的实现。

Flower 监控页面：

```Plain Text
http://127.0.0.1:5556
```

![Image](assets/images/9aab7f5d3d/image-08.png)

http://127.0.0.1:8004：

![Image](assets/images/9aab7f5d3d/image-09.png)

虽然两个界面都可以正常显示，但是点击short按钮没有按照预期进行轮训刷新：

打开页面的开发者模式： Network -> 勾选保留日志，然后再次点击 Short 按钮：

![Image](assets/images/9aab7f5d3d/image-10.png)

`main.js` 成功加载，点击 Short 也确实发出了 **`POST /tasks`**，但 API 返回 **500**。因此页面表格没有内容、Flower 没有新任务，是因为提交任务这一步失败了。

再次查看 docker 日志：

```JSON
docker compose logs --tail=100 web
```

![Image](assets/images/9aab7f5d3d/image-11.png)

发现是版本冲突问题：点击 Short 按钮后，FastAPI 执行到 `create_task.delay(...)`，但 Celery 的 Redis 传输组件 **Kombu** 发现容器里的 `redis-py` 版本太旧，因此任务还没发进 Redis 就报了 500。Flower 没有新任务也就符合这个现象。

因此需要在`project/requirements.txt`中修改redis版本：

```JSON
redis>=6.1,<7
```

然后在该项目根目录重新构建容器，使新依赖真正安装进去：

```JSON
docker compose up -d --build
```

Web、Worker 和 Flower 共用的镜像会重新构建，相应容器通常会被替换。Redis 容器一般不会因为这次 Python 依赖变化而重建。

再重新打开 `http://127.0.0.1:8004`，点击short按钮：

![Image](assets/images/9aab7f5d3d/image-12.png)

同时观察到 `http://127.0.0.1:``5556`：

![Image](assets/images/9aab7f5d3d/image-13.png)

![Image](assets/images/9aab7f5d3d/image-14.png)

![Image](assets/images/9aab7f5d3d/image-15.png)

这三张图说明任务链路已经跑通：**1 个 Worker 在线，处理了 1 个任务，该任务执行约 10 秒并成功完成**。

**Broker 显示 0 是正常的**：任务提交后进入队列，在线的 Worker 很快就把它取走了。Broker 页主要看“现在还排队多少”；已经执行完的任务应在 **Tasks** 页看。若想观察队列积压，可以连续快速提交多个 Long 任务，并在 Worker 处理不过来时查看 Broker 的 `MESSAGES` 是否增加。

---

#### 3.2.2 测试多次点击 Long 按钮

多次连续点击Long按钮，每点一次就会向 `POST /tasks` 提交一个约 30 秒的独立任务。

![Image](assets/images/9aab7f5d3d/image-16.png)

![Image](assets/images/9aab7f5d3d/image-17.png)

但是发现Broker 仍显示 `0`：Celery Worker 默认可能同时运行多个子进程，所以点 5 次也可能很快全部被取走：

![Image](assets/images/9aab7f5d3d/image-18.png)

---

#### 3.2.3 测试先暂停 再启用 Worker

如果想观察什么时候flower界面的 Broker才有内容：

**先暂停 Worker，让任务留在 Redis 队列里**。

```JSON
docker compose stop worker
```

![Image](assets/images/9aab7f5d3d/image-19.png)

再连续点击 **Long** 3 次。每次点击都会提交一个新任务；由于 Worker 已停止，任务暂时无人领取。刷新 Flower 的 **Broker** 页面。

![Image](assets/images/9aab7f5d3d/image-20.png)

重新启动 Worker：

```Plain Text
docker compose start worker
```

再刷新 Broker 页面，观察 `MESSAGES` 逐渐降为 `0`；同时在 **Tasks** 页观察任务执行结果。

查看对应的 docker worker 日志（并持续观察新日志 -f）;

```JSON
docker compose logs -f --tail=100 worker | Select-String "received"
```

![Image](assets/images/9aab7f5d3d/image-21.png)

标出的三个任务就是重新启动 worker之后认领的任务：

同时记录下任务的id还可以筛选出所有和任务相关的日志：

```JSON
docker compose logs --tail=200 worker | Select-String "c32be938"
```

可以观察到从received到执行完正好经过了30s：

![Image](assets/images/9aab7f5d3d/image-22.png)

---

### 3.3 查看服务的日志

查看 Worker：

```Plain Text
docker compose logs -f worker
```

![Image](assets/images/9aab7f5d3d/image-23.png)

查看 API：

```Plain Text
docker compose logs -f web
```

![Image](assets/images/9aab7f5d3d/image-24.png)

查看 Redis：

```Plain Text
docker compose logs -f redis
```

![Image](assets/images/9aab7f5d3d/image-25.png)





