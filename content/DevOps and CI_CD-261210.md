# DevOps and CI/CD-261210

https://bytebytego.com/guides/devops-cicd/

DevOps 是一套将软件开发（Dev）和 IT 运维（Ops）相结合的实践体系。其目标是缩短系统开发生命周期，并以高质量的软件提供持续交付。

CI/CD 代表持续集成（Continuous Integration）和持续交付（Continuous Delivery）。CI/CD 是一种通过在应用开发阶段引入自动化，频繁向客户交付应用的方法。

## 一、CI/CD 流水线的简要解释

https://blog.bytebytego.com/p/a-crash-course-in-cicd

软件开发生命周期包含多个阶段：开发、测试、部署和维护。CI/CD自动化并整合这些阶段，以实现更快更可靠的发布。

当代码被推送到git仓库时候，会触发一个自动化的构建和测试过程。运行 End-to-end（e2e）测试用例以验证代码。如果测试通过，代码可以自动部署到预发布/生产环境。如果发现问题，代码会被退回到开发阶段进行修复。这种自动化的流程为开发者提供快速的反馈，降低生产环境中出现错误的风险。

![Image](assets/images/958da526c6/image-01.png)

CI（continuous integration）实现 build、test、merge的自动化。每当代码提交时，它都会运行测试用例，方便及时检查出集成的问题。这个阶段鼓励频繁提交代码并获得快速反馈。

持续集成的主要目标是高效地将源代码集成到共享仓库中。一旦向版本控制系统提交更改，就会执行自动化构建和测试用例，以确保代码的功能性和有效性。

---

CD（continuous deployment）是CI 之后的阶段，将每一次通过自动化测试阶段的代码变更自动部署到生产环境。它确保软件能够通过自动化工作流程在任何时候可靠地发布。

持续交付的目标是高效地将有价值的代码变更转化到生产环境。第一步是通过构建过程将代码转换为可部署的软件。第二步是在进入生产环境之前经过多个测试。

通常，组织维护多个测试环境，如“QA”、“性能测试”或“预备”。软件会在每个环境中进行测试，以确保其部署准备充分。

## 二、Docker是如何工作的

https://bytebytego.com/guides/how-does-docker-work/

![Image](assets/images/958da526c6/image-02.png)

docker架构包括三个组件：docker client 、docker host、docker registry（注册表）

- Docker client：docker client 和docker daemon（守护进程，dokcer架构中核心后台服务）通信

- Docker host：daemon 监听 docker API 请求，并管理images、containers、networks和volumes这些 docker 对象

- Docker registry：存储 docker 镜像，docker hub是任何一个人都可以使用的公共注册表

以 docker run 命令为例：

![Image](assets/images/958da526c6/image-03.png)

## 三、为什么Nginx如此受欢迎

https://bytebytego.com/guides/why-is-nginx-so-popular/

![Image](assets/images/958da526c6/image-04.png)

架构稳定、并发强悍、流量分发、响应极快、降低后端负担五个核心优势。

### 3.1 Nginx的架构

![Image](assets/images/958da526c6/image-05.png)

Nginx使用主从（Master-Worker）进程模型。Master负责读取配置，管理Worker；worker进程负责处理实际的请求。这种设计极其稳定，且worker之间相互独立，通常采用异步非阻塞机制，因此具有超高的并发处理能力。

### 3.2 高性能web服务器

Nginx可以轻松处理海量并发连接，在面临高流量负载时，它能够极其高效稳定地提供静态内容（HTML、CSS、图片等）服务，只需要消耗极低的内存。因此Nginx可以作为极速的静态资源服务器。

### 3.3 反向代理

反向是相对于正向而言的。正向服务器的例子就是我们所说的VPN，比如客户端要访问google，直接无法访问到，因此连接VPN或者代理软件作为中介（代理服务器）来进行访问。在这个过程中，代理服务器是服务于客户端的，目标服务器不知道真正的客户端是谁，只知道是代理服务器发来的请求。

而反向代理则服务于客户端，客户端的请求先发送到Nginx代理服务器，Nginx将流量分发（负载均衡）到多个后端服务器上，这样可以隐藏后端真实IP，提高安全性，同时还能防止单台服务器被压垮。

为什么可以隐藏后端真实IP呢？在典型的部署中，Nginx具有公网IP。客户端是可以直接访问到的，真正的后端服务器往往部署在内网中，只有局域网IP，因为外网无法直接路由到内网，所有客户端无法直接访问后端服务器，自然也就无法探测到后端服务器的真实IP。

客户端首先与Nginx建立TCP连接，Nginx再作为新的客户端，与后端服务器建立一条新的TCP连接，Nginx把收到的客户端的请求转发给后端，后端服务器处理完后，把响应发给Nginx，Nginx再回传给客户端。

当 Nginx作为一个反向代理工作时，为了提高整体性能和减轻后端压力，它默认开启了proxy buffering。后端服务器吐出一点数据，Nginx接收后不立刻发给客户端，而是先存放在Nginx自己的内存缓冲区里，只有当缓冲区满了（4KB或者8KB），或者后端服务器把整个响应发完并关闭了连接，Nginx才会把这一批数据打包，一次性发给客户端。对于普通的网页请求，Nginx这么干非常完美，极大节省了网络交互开销。但是对于SSE而言，彻底破坏了SSE的实时性，因此使用SSE时候必须要在Nginx配置中禁用buffer，设置 `proxy_buffering off`。

### 3.4 内容缓存

Nginx内置了强大的缓存功能，当请求到达时，如果需要的内容在缓存内容中，Nginx可以直接极速返回，无需再去请求后端，极大地减轻了后端服务器的压力，并加快了页面渲染的速度。

### 3.5 SSL终止

Nginx内置对SSL/TLS的支持。它可以充当“解密者”，负责处理所有来自客户端的HTTPS加密请求，解密后转为普通的HTTP请求转发给后端服务器。这就卸载了后端服务器的解密压力，让后端能够专心处理业务逻辑。

## 四、K8s

![Image](assets/images/958da526c6/image-06.png)

K8s是一种容器编排系统，它用于容器的部署和管理。其设计深受谷歌内部系统Borg的影响。

K8S集群由一组称为节点的工作机器组成，这些机器运行容器化应用程序，每个集群至少有一个工作节点（Worker Node）。工作节点承载构成应用工作负载组件的Pods，control plane管理集群中的worker nodes和pods。在生产环境中，control plane 通常跨越多台计算机，集群通常运行多个节点，从而提供容错和高可用性。

### 4.1 control manager组件

#### 4.1.1 API Server

API服务器和k8S集群中的所有组件通信，所有对pod的操作都是通过与 API服务器通信来执行的。

#### 4.1.2 Scheduler

调度器会监控pod上的工作负载，并为新创建的pod分配负载。

#### 4.1.3 control manager

控制器管理器运行这些控制器，包括Node Controller、Job Controller、EndpointSlice Controller 和 ServiceAccount Controller。

#### 4.1.4 etcd

etcd是一个键值存储，作为kubernetes用于存储所有集群数据的后备存储。

### 4.2 Nodes节点

#### 4.2.1 Pods

Pod是一组容器，是k8s管理的最小单元，pod中每个容器都应用一个IP地址。

#### 4.2.2 Kubelet

在集群中每个节点上运行的agent，它确保容器运行在一个pod上

#### 4.2.3 Kube-proxy

Kube-Proxy 是一个运行在集群中每个节点上的网络代理。它负责路由从服务进入节点的流量。它会将工作请求转发到正确的容器。

