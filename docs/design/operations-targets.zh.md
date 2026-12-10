# 运维目标 — 架构设计

这个框架是什么、不是什么，以及每一部分为什么是这样。

本文描述的是设计，不是实现。满足同一组契约的另一种实现，仍是同一个设计。

---

## 1. 问题

在 AI Shell 里工作的智能体，要操作坐在它旁边那个人能操作的系统：云账号、Kubernetes 集群、只在
内网里应答的数据库。三个事实塑造了下面的一切。

**每样东西都在某个东西后面。** 生产数据库没有公网地址。云账号只应答签过名的请求。进去的那条
路由是 target 上的配置，所以智能体是**经由**一条路由工作，而不是**携带**一条：它手上的是一个名字，
而打开每一跳的那份凭据，留在路由指向的地方。

**这些系统不收敛。** 华为云账号靠一对 AK/SK 加一套华为私有的签名。集群靠 kubeconfig 和 Kubernetes
API。数据库靠 TCP，说的是它自己的协议。没有任何标准覆盖它们全体，而发明一个的代价会超过分别
封装每一个。

**一个人同时操作好几个。** 两个华为云账号、十个集群、一个私有云。智能体必须能指明一次调用是给
哪一个的；没有任何一个是「当前那个」。

所以设计问题是：**让智能体能够操作任意多个它无法直接访问的外部系统，而框架完全不知道这些系统
是什么。**

---

## 2. 模型

**这个系统只回答两个问题，别的什么都不回答：什么存在，以及怎么到达它。** 契约里的每一个类型都属于
其中一个，而混乱正是在一个被另一个回答的时候开始的。

```
什么存在                              怎么到达它
─────────────                        ───────────────
target    一个账号或集群               路由们  串有序的跳：一条通往
resource  它里面的某样东西                       target 自己的服务，一条通往
                                                它里面的资源
```

### 2.1 什么存在

| 东西 | 是什么 | 属于谁 |
|---|---|---|
| **target** | 一套已配置的系统——一个账号或一个集群：`hw-prod`、`k8s-staging-cn`。 | 人 |
| **resource** | 存在于某个 target 里的一样东西——`rds-prod`、pod `mysql-0`、主机 `bastion-1`。 | target 自己的那套系统 |
| **connector** | 知道某一类 target、或某一种协议的代码。一个插件。 | 一个包 |
| **operation** | 一个 target 提供的动作——`list_rds`、`terraform_apply`。 | 连接器 |

**target 是一套「有人为它配置了一条入口」的系统。** 它是一个账号的 API，或者一个集群的 API
server。让它成为 target 的，不是它是什么，而是**它的凭据归档在这里、并且有连接器服务它的 kind**
——这正是它能到达许多资源、而不必事先被逐一告知的原因。

**同一个东西可以同时是一个 target 和一个 resource，而不需要任何规则来允许它。** 一个云账号的 API
列得出那个账号拥有的集群，所以集群 `cce-1` 是 `hw-prod` 的一个 **resource**：枚举找到了它、名册
持有它。而到达 `cce-1` **里面**的 pod，需要一份 kubeconfig——另一份凭据、对着另一个 API——一个人
把它归档下来的那一刻，就把 `cce-1` 配置成了 kind 为 `kubernetes` 的 **target**。两者同时为真，因为
这两个词回答的是不同的问题：*resource* 相对于包含它的那个 target；*target* 说的是「有人存了一份
凭据来直接到达它」。Terraform 用一个对象上两个 provider 做的就是这件事，`aws eks` 与 `kubectl`
并排也是同一个理由。

**两者靠各自提供的东西分辨，而不是靠名字。** `hw-prod` 回答 `list_ecs`；`cce-1` 回答
`list_pods`。一个读 `targets_list` 的模型看得到两者，并且知道该调哪一个，不需要名字不一样。

**资源是那个东西，不是到达它的方式。** `rds-prod` 是某人买下的一个数据库。它今天经堡垒机到达、
明天直连到达，并不会让它变成两样东西。

**堡垒机是一个资源。** 它有自己的地址、名字和凭据；人可以像到达任何一台主机那样到达它。让它显得
特别的，只在于它出现在一条路由里——**它是一个用来到达另一个资源的资源，而那是关于路由的事实，
不是关于堡垒机的事实。**

### 2.2 怎么到达它

**一个 target 有两个面，而每一个面可能各自需要自己的入口。** 它的**服务**是 `run` 说话的对象——
云的 API、集群的 API server。它的**资源**是 `openChannel` 到达的东西——一个数据库、一个 pod。
一条路由是一串要穿过的跳，可能为空，而每个面各有一条：

```
serviceRoute   怎么到达这个 target 自己的服务          [] 或 [bastion-1]
route          怎么到达它里面的资源                    [] 或 [bastion-1]
```

这个区分不是装饰。一个云账号的 API 在公网上，而它后面的数据库不在，所以 `run` 直接 dial API、
`openChannel` 走堡垒机——同一个 target，一条路由非空。一个私有集群是反过来的那个情形，而它让这件事
显形：它的 API server 只能从 VPC 里面到达，所以**集群自己的操作也要走堡垒机**，而它的 `serviceRoute`
就是说明这件事的东西。

```
hw-prod   serviceRoute []             route [bastion-1]     ← API 公网，RDS 私网
k8s-dr    serviceRoute [bastion-1]    route []              ← API 私网，pod 经 API
k8s-prod  serviceRoute []             route []              ← 两者都够得到
```

**它们是二选一，不是叠在一起。** 对一个集群的 `openChannel` 先读它的 `serviceRoute`（为了到达
API），然后在它里面 port-forward，所以集群的 `route` 保持为空。一个云账号的 `serviceRoute` 为空，
而 `route` 携带通往它数据库的堡垒机。一个两者都需要的 target，等于说它的资源既不通过它的服务、
也不通过这台主机可达——这里的任何连接器都承载不了那种说法（§6.3.1）。

一跳点名一个资源，在那个持有它的 target 里：

```
[bastion-1]       经 bastion-1
[bastion-1, j-2]  先经 bastion-1，再经 j-2
```

路由是一串**资源**，不是一串主机或地址，因为每一跳需要它自己的凭据，而每份凭据都归档在某个资源
下面（§5.1）。所以一跳，就是调用方本来就会点名的那种 `ResourceRef`，再加上它属于哪个 target。

**路由是配置，并且属于写下它的那个 target。** 每一条都在一条通道或一个操作打开时被读一次，在那个
东西活着的时候不变。

两个各自到达同一个网络的主机得到两个 target。**路由是一个 target 对「我怎么进到它里面」的回答**，
在配置那个 target 时写下的——不是每次调用时的选择，也不是模型提供的。

**到达服务先于到达它里面的一个资源。** 一个私有集群的 pod 是按 *堡垒机 → API server →
port-forward* 到达的，而那个顺序是唯一能行的——因为做 port-forward 的正是那个 API。

### 2.3 两个问题由不同的工具回答

| 工具 | 读「什么存在」 | 用路由 |
|---|---|---|
| `targets_list` | ✓ 列出目录 | —— |
| `targets_run` | ✓ 点名一个 target 和一个操作 | **`serviceRoute`**，当它非空时 |
| `targets_connect` | ✓ 点名一个资源 | **`route`**；集群则先 `serviceRoute` |
| `targets_exec` | —— | ✓ 在它上面执行 |
| `targets_close` | —— | ✓ 拆掉它 |
| `targets_route` | —— | **写一条** |

**`targets_run` 与 `targets_exec` 的区别在 `runsOn`，不在于需不需要一条流。** `list_rds` 签一个
HTTPS 请求；`sql` 说 MySQL。两者都是在一个 socket 上过的字节，而唯一的问题是**哪个 socket**——
所以作用在 target 本身上的操作是一次 `run`，作用在一条打开的通道上的是一次 `exec`（§7）。一个
**公网** API 不需要路由，那是多数 `run` 什么都不走的原因；一个私网的则需要任何别的操作都需要的
那些跳。

### 2.4 一个地址从哪来

**一跳是一条边，不是一台机器。**

```
本机  ══进入══>  bastion-1  ══进入══>  j-2  ══>  rds-prod
      边 0                边 1          最后一条边
```

**每条边都点名它进入什么（`ref`）。只有它后面还有一跳时，它才点名字节送到哪（`next`）。**

```
有跳的边   ref = bastion-1   next = rds-prod    这一跳转发到 rds-prod
有跳的边   ref = j-2         next = rds-prod    这一跳转发到 rds-prod
无跳的边   ref = rds-prod    next = 缺席        没有东西要转发；这条流**就是**
                                                rds-prod 自己的 socket
无跳的边   ref = mysql-0     next = 缺席         一次到 mysql-0 那个端口的 port-forward
```

**路由里有跳的那几条边，也包括最后一跳**：最后一跳转发到正在被打开的那个资源（或者在一条
`serviceRoute` 里转发到 target 自己的服务），所以它像任何一条边一样有 `next`。没有 `next` 的，
是**零跳路由**那唯一一条边——那里资源不是被转发到的，而是被打开的。

**这不是为了方便——这就是那三台 transport 实际做的事。** `ssh2` 的 `forwardOut(host, port)` 收一个
目的地；`net.connect(host, port)` 不收；`portForward(namespace, pod, ports, …)` 收一个 pod 和一个
端口，而没有「然后去哪」这个参数。一个把 `next` 设成必填的签名，会逼着后两者给它编一个意思，而它们
会各自编出一个不同的——那正是这个区分要消掉的那个 bug（§9.6）。

所以目的地永远是一个 `ResourceRef`，从来不是一个裸地址——**一个 pod 的目的地是一个 pod 加上一个
端口，而只有开这条边的 transport 知道该怎么读它。**

「进入」那一端 dial 的地址有两个来源，由该资源的 kind 决定：

| 资源 | 它的地址从哪来 | 为什么 |
|---|---|---|
| 云账号里的 `rds-prod`、`bastion-prod` | **找到它的那次枚举**——`list_rds` 与 `list_ecs` 报出内网与公网地址 | 云两个都知道，而只要实例还在，它们就不变 |
| pod `mysql-0` | **哪个都不来** | port-forward 经集群 API 按名字到达它；没有地址可 dial，只有一个端口 |

**堡垒机的地址也是枚举出来的，而这对一个智能体自己部署的堡垒机尤其要紧。** `terraform_apply`
创建一台 ECS；`list_ecs` 把它连同两个地址报出来；名册像任何其他资源一样持有它。它身上没有任何东西
是人输入的。

**人决定的不是一个地址，而是「这个资源是一条入口」。** 把 `bastion-prod` 放进 `hw-prod` 的路由
就是那个决定，而它是唯一一个判断而非事实的步骤（§9.3）。同一台 ECS 不在任何路由里是一台机器；
在一条路由里就是一台堡垒机。

**一台 ECS 被枚举时不带 `protocol`**，因为账号那套系统知道它是一台机器、而不知道谁在上面说话——
SSH、RDP，还是什么都没有。协议是在这个资源被当成一跳时写在**跳上**的，而那也正是「它是一条入口」
那个决定。`RouteHop.protocol` 就是那个字段；当名册条目已经说了（一次枚举把某台堡垒机标成 `ssh`
的情形），它就缺席。

**一朵云对一台实例报两个地址，而一条路由在不同位置用不同的那个。** 第一跳是从外面 dial 的，所以
它要公网地址；它之后的每一跳是从一个已经知道内网地址的网络里 dial 的。所以一跳可以携带它自己的
`endpoint`，而它覆盖名册缓存下来的那个：

```ts
hop 0   { target: 'hw-prod', resource: { kind: 'ecs', id: 'bastion-1',
                                          endpoint: { host: '34.x.x.x', port: 22 } } }
         // 从这里进入，所以：公网
hop 1   { target: 'hw-prod', resource: { kind: 'ecs', id: 'j-2',
                                          endpoint: { host: '10.0.2.9', port: 22 } } }
         // 从 bastion-1 进入，而它在 VPC 里面，所以：内网
```

**所以 `endpoint` 是一条「路由跳」的属性，不是一个资源的属性。** 它在 `ResourceRef` 上，那是调用方
交给 `openChannel` 的东西；它也在 `RouteHop` 上，好让写这条路由的人说清这条边用两个地址里的哪一个。
`ResourceRecord` 可以把某次枚举学到的那个缓存下来，但缓存只是跳可以覆盖的默认值，不是事实：pod 的
地址会变，任何持久的东西都不能依赖它。

这正是为什么一个资源今天经堡垒机、明天直连，名册却一点都不用改：**名册说什么存在，路由说怎么到达
——而只有路由携带过地址。**

`Endpoint` 的 `host` 是可选的，因为一个按名字到达的资源只有一个端口、没有地址。它的定义在 §6.3，
和其余的可达性类型放在一起。

---

## 3. 一次调用，端到端

比起一列契约，用一个走过的例子来读这个设计要容易得多。

**这个人配置了 `hw-prod`**，一对 AK/SK，以及 `k8s-prod` 的一份 kubeconfig。两者都还不知道自己的
资源有哪些——这是正常的。

**模型看目录。**

```
aishell__targets_list()
→ [ { label: 'hw-prod',  kind: 'huaweicloud', served: true, writable: false,
      credential: 'verified', ops: [list_rds, list_ecs, …, terraform_apply],
      resources: [], protocols: ['mysql', 'redis'],
      serviceRoute: [],
      route: [ { resource: { kind: 'ecs', id: 'bastion-1',
                              endpoint: { host: '34.x.x.x', port: 22 } },
                 protocol: 'ssh' } ] },
    { label: 'k8s-prod', kind: 'kubernetes', served: true, writable: false,
      credential: 'verified', ops: [list_pods, get, logs, apply],
      resources: [], protocols: ['mysql', 'redis'],
      serviceRoute: [], route: [] } ]
```

`resources` 是空的，因为还没有任何东西经由这两个 target 到达过。`ops` 是目录，所以模型知道
`hw-prod` 能回答 `list_rds`。`serviceRoute` 在两个 target 上都是空的：`hw-prod` 的 API 是公网的，
而 `k8s-prod` 就在 AI Shell 所在的网络里。它存在这件事本身，是让一个私有集群以后可以被配置、而不
引入任何新概念的东西（§2.2）。

**模型问存在什么。**

```
aishell__targets_run('hw-prod', 'list_rds', { region: 'cn-north-4' })
→ [ { kind: 'rds', id: 'rds-prod', protocol: 'mysql',
      endpoint: { host: '10.0.3.7', port: 3306 } } ]
```

答案就是 `ResourceRef` 的形状，所以模型手上的东西正好够填一个引用。协议在那里，是因为连接器
那套系统这么说了——一个读到 `3306` 就猜 MySQL 的模型多数时候对，而在某人把数据库挪到 `13306`
时会静默地错。

`list_rds` 走的是 `hw-prod` 的 **`serviceRoute`**，而它是空的，所以连接器签了一个 HTTPS 请求并
从本机发出。它**没有**走 `route`：堡垒机是到达那个数据库的方式，而经它到达账号的 API 会是一跳
什么都换不来（§2.2）。

**模型连接。**

```
aishell__targets_connect('hw-prod', { kind: 'rds', id: 'rds-prod' })
→ ok: false, code 'NO_CREDENTIAL'
  message: `rds-prod` 需要密码。请让这位用户在那个资源的设置里添加一份，然后重试。
```

target 的 AK/SK 不是数据库的密码。一份到达账号；另一份在数据库被买下时就设定了，而云从不把它
还回来。

`rds-prod` 在更早一次调用里就进了名册：`list_rds` 返回了它，而 `run` 的第 4 步把它归档了（§6.4）。
这正是 `connect` 能够点名它的原因——一个名册里没有的条目回答 `UNKNOWN_RESOURCE`（§8），所以是
枚举那一步让连接成为可能。

**人来填。** 配置页显示 `rds-prod  mysql  — 无密码`，而 `更新` 打开协议连接器声明的那张表单。

**模型重试。**

```
aishell__targets_connect('hw-prod', { kind: 'rds', id: 'rds-prod' })
→ { handle: 'h-1', ops: [query, tables], protocols: [] }
```

在它底下：框架读了 `rds-prod` 的名册条目——`mysql`、`10.0.3.7:3306`——然后走了一遍 `hw-prod` 的
路由。它有一跳，`bastion-1`，因为 AI Shell 在 VPC 外面。那条边在 `34.x.x.x:22` 进入堡垒机，并让它
把字节送到 `10.0.3.7:3306`——一条 SSH `direct-tcpip` 通道——资源自己的密码随后在回来的那条流上
完成了一次 MySQL 握手。

AK/SK 在通道里没有参与。它签的是前一步那个 HTTPS 请求，而一个签过名的请求承载不了 TCP 连接（§2.2）。

这里的 `handle`，以及任何工具作答时的 `handle`，都是一个 **id**。那个持有通道和连接器操作的
`Handle` 对象留在框架里（§6.2）；拿到它的调用方就够得着那条流。

**模型干活。**

```
aishell__targets_exec('h-1', 'sql', { sql: 'select count(*) from orders' })
→ { rows: [ { count: 18422 } ] }

aishell__targets_close('h-1')
→ { closed: true, stopped: [] }
```

没有任何东西把 socket、地址或密码交给调用方。

**而如果活很长：**

```
aishell__targets_run('hw-prod', 'terraform_apply', { … })
→ { kind: 'background', jobId: 'aishell-target-9f2c…' }
```

模型用它宿主自己的 `job_output` 去收；Session 面板在宿主自己的「后台任务」分区里显示它。两个
都不是本框架的界面，也都不需要是。

---

## 4. 权限

这里的三条规则决定每一个权限问题，而每一条都把权限的**主体**锚在「被改变的东西」上，而不是锚在
改变它的工具上。

**一、权限是就一个动作持有的，不是就一个调用方持有的。** 这套框架里没有「某个 agent 可以做 X」
这种东西。一个决定是向一对具名的对象问的，也只回答那一对：操作一个账号，说不出操作另一个账号的
任何事，也说不出任何「不是对账号的操作」的事。

**二、对系统的权限和对工具的权限是两个主体，彼此都不蕴含对方。** 触达一台云资源或一个
Kubernetes 集群，是关于一个真实的、常常不可逆的系统的决定。登记一个环境、存一份凭据、写一条
路由，是关于 AI Shell 本身的决定：它们不碰任何云上的对象，撤回它们在这个工具之外不花任何代价。
一个权限回答不了这两件事——被允许改一个账号的会话，并不因此被许可去重塑注册表；被允许重塑注册表
的会话，也没有得到进入任何账号的能力。

**三、权限不在的时候，答案是拒绝，绝不是一张自己问、自己答的卡片。** 一个受限制的一方能够提出、
又能够替自己回答的权限问题，不是一道检查。所以主体决定形式：

| 这个动作改的是 | 由什么决定 | 被拒时 |
|---|---|---|
| 云资源、集群 | `(会话, 目标)` 这一对 | `READ_ONLY`，并点名人可以用的那个界面 |
| AI Shell——它的注册表、它存的凭据、它把字节发往哪里 | 人，每次调用确认一次 | 这次更改不发生 |

**`writable` 回答第一行，别的什么都不回答。** 它管辖触达真实系统的那些操作；第二行上的动作它一个
都不管。

| 动作 | 改的是什么 | 由什么决定 |
|---|---|---|
| `targets_run`、`targets_exec` 的写 | 云资源、集群 | `writable(会话, 目标)` |
| `targets_connect` 和每一次读 | 什么都不改 | 什么都不查 |
| `targets_add`、`targets_remove` | AI Shell 的注册表与已存凭据 | 人，每次调用确认一次 |
| `targets_route` | AI Shell 把字节发往哪里 | 人，每次调用确认一次 |

**把 `writable` 用到第二行上，就是拿目标的权限去质问注册表**——所以两行分开判，而不是用一道
主体更宽的检查来判。

权限的作用域是 **(会话, 目标)**，而一个会话的答案由三个值推导出来，而不是存成一个：

```
writable(会话, 目标) =
    已撤销(会话, 目标) ? false
  : 起点姿态 || 已授予(会话, 目标)
```

- **起点姿态**是 AI Shell 声明的：默认 `read_only`，只操作沙箱的 AI Shell 可以声明
  `read_write`。它是配置（本插件的 `startupPosture`），随 profile 一起版本化，而且它是一个
  **起点**——既不是天花板，也不是会话动不了的地板。
- **已授予**是会话在只读起点之上加的东西。
- **已撤销**是会话从读写起点上拿走的东西。

两组例外分开保存，而不是每对存一个「模式」，这正是要点所在：一个以读写起步的 AI Shell，配上
一个人把某个生产目标捏回只读，需要的是「除了这个之外都可写」——每会话一个集合说不出这句话，
因为它的补集是「什么都不可写」，那是另一种姿态。

**每一对都从姿态开始，而创建目标时不问这件事。** 添加的人想的是「连上我的账号」，不是「这东西
应该被允许做什么」；在那个时刻问，只会被猜一个答案。真正要紧的那个开关在 Session 面板的
那一行上。

**把一个目标设成与姿态相同的值会删掉例外**，所以集合里只留与默认不同的东西。一个会话先授予再
撤销某个目标，就回到了起点，没有留下要同步的副本。

- 两个会话可以对同一个目标持不同看法，而两者都是对的。
- 一个会话可以把 `xx-dev` 当作可写、把 `xx-pro` 当作只读。
- 改一对，不影响任何其他一对。

**这张表活在内存里。** 重启把每一对都恢复成姿态，而那是安全的失败方向。已销毁会话的条目随它
一起消失。

**打开一条句柄不授予任何权限。** 权限是对每个操作单独判定的：

```
t0   connect(target: k8s-prod, resource: pod/api)   → 句柄 h-1，操作 [query, exec]
t1   这个人把「本会话 × k8s-prod」设为只读
t2   exec(h-1, "query")   允许   —— 该操作不改变任何东西
t3   exec(h-1, "exec")    拒绝   —— 而本会话不允许
t4   这个人把它改回读写
t5   exec(h-1, "exec")    允许   —— 同一个句柄，不重连
```

三条推论，都是刻意的：

- 只读会话仍然可以打开句柄。调查正是只读的用途。
- 操作是资源的属性。一个 pod 提供 `exec`，无论本会话能否调用它。
- 权限变化不关闭句柄。句柄是一条路；权限是关于要不要走这条路的决定。

### 4.1 被拒的写没有对话框

能放宽一对权限的只有人，而放宽发生在人看得见结果的地方：环境面板上的开关，它在写入之前就说出
目标与方向。**模型做的任何事都放宽不了一对权限。**

一个只被告知「只读」的模型会重试，所以 `READ_ONLY` 要说出补救：

```
`hw-prod` is read-only in this session, so `delete_ecs` did not run. Ask the
person to allow writing to it from AI Shell's environment panel — the
conversation's switch, or the target's row — then call again.
```

这句拒绝就是全部机制。一张模型能自己弹出的卡，等于给了会话一条给自己授权的路，而答案「允许这
一次写」与「允许所有写直到有人发现」无法区分。

### 4.2 配置是确认，不是门禁

添加目标、删除目标、写路由改的是 AI Shell。它们由人决定，每次调用一次，走宿主自己的提问界面：
卡片说出这次更改以及它带走什么，答案授权那一次调用。

- **每次调用都问**，包括同一件事的第二次。没有「本会话内一律允许」：答案的意义正是一个人读过
  了这一次的具体更改。
- **答案不授予任何东西。** 它授权这一次调用；它不碰 `已授予` 或 `已撤销`，下一次操作照旧读那
  一对权限。
- **卡片带的是后果，不是一个动词。** 删除目标时会列出随之删除的资源凭据。写路由时会列出每一跳
  以及该跳覆盖的地址——一跳的 `endpoint` 决定下次连接时已存的凭据被送往哪里，藏着它的卡片说的
  就不是同一件事了。
- **非法的更改在弹卡之前就被拒绝。** 检查先跑，所以人永远不会被要求批准一个马上要被拒的东西。
- **没有界面就不改。** 无头 AI Shell 会拒绝，并指出人的配置页面——那是人够得着、而模型够不着
  的界面。
- **被委派的 agent 不能问。** 卡片属于一个人正在看的会话；子 agent 把需要的更改带回去，由父
  会话去问。

---

## 5. 凭据

### 5.1 两个作用域，因为它们是两个事实

| | target 的凭据 | 资源的凭据 |
|---|---|---|
| 打开什么 | 那个账号或集群 | 一个数据库、一台主机 |
| 谁设的 | 人，在这里 | 创建那个资源的人，在别处 |
| 例子 | AK/SK、kubeconfig | RDS 密码、实例密钥 |
| 能从云上读回吗？ | 不必——它是在这里输入的 | **从不**——云不返回它 |

一个 target 到达许多资源，而那些资源并不共享一份凭据。所以资源凭据归档在它自己的键下：

```
target/<label>                        账号的访问凭据
resource/<target>/<id>                某一个资源自己的凭据
resource/<target>/<namespace>/<id>    同上，当这个 id 需要一个作用域时（§6.4）
```

存储的键是扁平字符串，而且它无法枚举，所以作用域被拼进键里，两者绝不撞车。框架从
`CredentialScope` 算出这个键；调用方自己拼字符串，正是键开始漂移的地方。

**namespace 那一段，恰好在这条记录带一个的时候才出现**，所以没有作用域的 kind 保持更短的键。
为 `prod/mysql-0` 写的凭据，永远不会被一次针对 `mysql-0` 的查找命中，反之亦然——而那正是这两个 pod
能被分开的全部原因。

### 5.2 一种形状，四种状态

**凭据是一组扁平字段。** 哪些字段承载认证由 `describe` 判定，而不是靠一个并存的判别字段。
kubeconfig 的 user 段携带 token、客户端证书、或一个 exec 提供方，标准客户端按固定顺序解析它们；
没有字段记录「当初选了哪种方式」。

让这件事安全的规则不是「永不推导」，而是 **「只在一处推导」**。`describe` 就是那一处。

一个 target 的凭据有四种状态之一，每次读取时推导：

```ts
type CredentialState =
  | 'absent'      // 没存过；调用以 NO_CREDENTIAL 失败
  | 'unverified'  // 存了，而没有任何确定的结论
  | 'verified'    // 存了，且最近一次探测到达了系统
  | 'rejected'    // 存了，且最近一次探测被它拒绝了
```

**`absent` 与 `rejected` 不被合并。** 前者需要一份从未提供过的凭据，后者需要换一份。对一个刚刚
输进过密钥的目标说「没有凭据」，会让人去找错的问题。

**`unverified` 不是「凭据是坏的」。** 什么都没被判定：没跑过探测、连接器探不了、或者最近一次
探测回的是 `unknown`。

### 5.3 一次探测发现了什么

```ts
type ProbeResult =
  | { outcome: 'verified'; checkedAt: number }
  | { outcome: 'rejected'; reason: string; checkedAt: number }
  | { outcome: 'unknown';  reason: string; checkedAt: number }
```

**第三种答案是二值会丢掉的那一个。** 「系统拒绝了它」和「什么都没有回来」是两个不同的事实：
前者说换一份凭据，后者说等一等。折成一个 `reachable: false`，一次网络故障就会把人送去控制台
换一把本来就不是问题的钥匙。

`unknown` 不声称**为什么**。一个断掉的网络、一个 500、一次 TLS 失败、一次调用方无权发起的探测
——每一个都是 `unknown`，而每一个都没有检验凭据本身。

到 `CredentialState` 的映射是恒等：`verified` → `verified`，`rejected` → `rejected`，
`unknown` → `unverified`。

`probe` 在连接器上是**可选的**。一个没有办法便宜地检验凭据的连接器省略它，而它的目标报告
`unverified` 且没有探测记录——这与「我们问了、没得到答案」不同。

### 5.4 每次操作都重新读取

句柄保存的是一个 target 的名字，不是凭据。每次操作都从存储重新读取凭据。这正是让权限立即生效的
原因：在 connect 时借来的凭据，会让某个操作以这个人此后已经撤销的权限运行。

代价是每次操作一次存储读取。存储每次调用同步、不做缓存，所以这份代价是看得见的，而不是藏起来的。

**这条规则覆盖 `run` 与 `connect`，也覆盖 `exec`——这是一个有明确代价的刻意选择。** 一条通道的
socket 在打开时就认证过了，所以一个 MySQL 会话每次执行语句并不需要再要一次密码；在那条 socket 上
再读一次什么也换不来。读这一次换来的是**统一**：所有操作一条规则，而一份被人删掉或换掉的凭据，
不能被一条已经开着的通道绕过去。代价是：删掉一个资源的凭据，会让一条本来还能用的通道上的 `exec`
被拒绝。

**唯一的例外是 `ConnectorChannel.credential`，而这个例外正是本文档此前否决过的那个方案**——
在把下面的理由拿去对照真实连接器实测之后采纳的。

一条通道声明它的操作到底要不要读凭据：对一条已认证 socket 上的会话是 `'none'`（一个 MySQL 会话、
一个 Redis 连接），对一个每次请求都要签名的连接器是 `'read'`（一个每次调用都新开 WebSocket 的
Kubernetes `exec`）。框架在通道创建时读一次，之后 `exec` 就知道要不要读存储、以及缺凭据是不是
一个拒绝。

**此前那个论证为什么输了。**「每次操作都读」这条规则的理由是统一，前提是没观察到任何一个活会话
需要比凭据活得久。两个事实推翻了它：

- **凭据不在 socket 上。** 一个 MySQL 会话在握手时就认证完了；每次执行语句再读一次密码，对一条
  已经开着的 socket 什么也证明不了。所以那次读取买到的是一条统一的代码路径，而不是安全。
- **它拒绝了本来已经认证过的工作。** 删掉一个资源的凭据，会让一条本来还能用的通道上的 `exec`
  被拒绝；而一个人在会话中途轮换了密码，会丢掉他正在用来调查的那个会话。

此前那段文字点名的代价——「每一个连接器都得弄对的第二种行为」——其实是一个连接器本来就会返回的
值上的一个字段，而一个漏掉它的连接器根本编译不过。这比一条会让活会话失败的规则便宜。
**关于统一的说法是对的；它换掉的那份准确，更值钱。**

这条规则仍然保证的是：**一个人删掉或换掉的凭据，在下一次读它的操作上生效**——对 `'read'` 通道的
每一个操作都是如此。对 `'none'` 通道，socket 就是那个权威，而框架按 §16.1 的寿命规则关掉它。

**续期在一把按目标分的锁下进行，而读也在锁里。**

```ts
refresh?(auth: Auth): Promise<Auth | undefined>
```

要不要续期由连接器决定——框架从不问「它过期了吗」，因为过期是凭据的属性，而凭据的形状属于
连接器。一把长期密钥立刻回答 `undefined`；一个时间已经走完的令牌会取回并返回新的那份。

锁覆盖存储读取、续期与存储写入三者。一个只锁「续期—写」的版本，仍然会把第一个调用者已经替换
过的那份凭据交给第二个调用者：它是在进锁之前读的，续期的是一份已经不在了的值，而提供方会把
第一个调用者此刻需要的令牌轮换掉。量过，两个并发调用者，配一个只续期过期凭据的连接器：

```
refreshCount: 1     两个调用者最终拿着同一份活的令牌
```

锁是按目标的，不是按会话的——凭据是一条记录——而它不在操作本身期间持有，所以一次慢的
`terraform apply` 不会挡住另一个会话的读取。

**这把锁是一张按 label 分的 promise 链，存在一张随 fiber 一起释放的 map 里。** 每个等待者往它那个
目标的链上追加，并等它前面的一切；链排空时条目被丢弃，所以这张 map 不会随每一个曾经见过的目标
增长。一个通用互斥库会用一份依赖做同样的事，而这条链是五行——要紧的是那张 map 会被清理，而一个
库不会为一个本框架自己选的 label 做这件事。

一次失败的续期像任何一次一样释放这条链：下一个等待者必须仍能尝试，否则一个连接器的错误就会
死锁掉那个目标上之后每一次操作。

### 5.5 一次拒绝是一个类型

发现凭据被拒绝的操作，抛出 code 为 `CREDENTIAL_REJECTED` 的 `ToolRefusal`（§8.2）。框架记下
`credential: 'rejected'`，并在工具结果到达模型之前宣告它。

**其他任何抛出都不动这个状态。** 一次超时、一个 5xx、缺少的一项权限——每一个都是一次失败，而
没有哪一个说明凭据好不好。把它们记成 `rejected`，会把一个人送去换一把本来能用的钥匙。

那个判定是一个类型，不是对消息做的启发式：宿主只在 `HarnessError` 上保留工具失败的
`{ name, code }`，所以错误类型本身才是把「为什么」带过边界的东西。

---

## 6. 可达性

### 6.1 两个角色

到达一个没有公网地址的资源，分两步，而每一步是一个不同的问题：

1. **把字节送到它那里。** 一台转发 TCP 端口的堡垒机；一次 Kubernetes port-forward；一条 SSH
   `direct-tcpip` 通道。答案永远是「远端浮现出一条流」，从来不是「这是服务器地址」。
2. **对它说话。** 在这条流上完成一次 MySQL 握手、发一个 Redis `PING`、走 PostgreSQL 的启动消息。
   这取决于在监听的是什么，而那不是 transport 知道的事。

一个连接器用「实现了什么」来声明它做哪一步：

| 角色 | 实现 | 读 `stream` | 例子 |
|---|---|---|---|
| **transport** | `connect(auth, ref, next?, upstream?)` | 作为 `upstream` | `aishell-dsh-direct`、`aishell-dsh-ssh`、`aishell-dsh-kubernetes` |
| **protocol** | `connectStream(auth, stream, ref)` | 是 | `aishell-dsh-mysql`、`aishell-dsh-redis` |
| **两者兼任** | 两者都实现 | 可以 | 一个既到达主机、又对它说话的连接器 |

**一台 transport 只有一个操作：开一条流，目的地可选。** 转发的那一类才有目的地——SOCKS5 的
`CONNECT`（RFC 1928）、HTTP 的 `CONNECT`（RFC 9110 §9.3.6）、SSH 的 `direct-tcpip`
（RFC 4254 §7.2）——而把它们链起来也是标准的：一跳产出的流，就是下一跳在里面开通道所接的输入。
`ssh2` 把这个叫「connection hopping」，实现方式是
`conn2.connect({ sock: streamFromConn1 })`；Kubernetes 客户端的
`portForward(namespace, pod, ports, output, err, input)` 从另一侧收的是同样的三样东西。

**打开的那一类没有目的地**，而那就是 `next` 为什么可选：`net.connect` 拨一条 socket 并交回来；
`portForward` 对某个 pod 的端口开一条流。两者都没有「然后去哪」。它们仍然是 transport——它们产出
一条路由或一个协议需要的那条流——它们只是从不转发（§2.4）。

**所以 `upstream` 是让一条链成立的东西**，而一台接不了 upstream 的 transport，会把每一条路由封顶在
一跳。`aishell-dsh-direct` 从本机 dial 并拒绝 upstream（§6.1.1）；`aishell-dsh-ssh` 与
`aishell-dsh-kubernetes` 在里面开。

```ts
interface RunContext {
  readonly session: string
  readonly workingDirectory?: string   // 绝对路径，来自宿主的服务
  readonly job?: JobWriter             // 仅后台操作
  readonly signal?: AbortSignal        // 仅后台操作
}
```

**`context` 是一次调用需要从周遭拿到的东西，而它是个参数，因为它逐次调用会变。** 三个值：会话、
会话目录、以及 job 的写入面与中止信号。

`workingDirectory` 存在，是因为一个操作的参数可能是**相对路径**——`terraform_apply` 的 `dir`。Node 会把它
锚在 `process.cwd()`，也就是宿主被启动时所在的目录，那跟一个人正在工作的会话毫无关系；宿主里每一条文件
工具都锚在会话上，所以这里的相对路径必须是同一个意思。框架来解析，因为只有框架持有
`workingDirectory.ensure(agent)` 需要的那个 agent。**连接器从不自己解析路径**——它要么拿到一个绝对路径，
要么拿不到并拒绝，而不是去猜。

`signal` 是 job 的中止。一个后台操作的 `cancel` 钩子不能 await 任何东西（注册表从一条不能等待的控制路径
调它），所以这个钩子通往工作的唯一路线，就是中止这个信号，由工作去观察它。没有它，一个被取消的
`terraform apply` 会继续建出一个没人在等的网络。

**一个 target 自己的操作用的是同一个想法，通过 `run` 的第四个参数。**

```ts
run?(auth: Auth, op: string, args: unknown, context: RunContext, upstream?: Duplex): Promise<unknown> | BackgroundHooks
```

当这个 target 的 `serviceRoute` 非空时，框架走一遍它，并把最后那条流交给连接器的 `run`。
`aishell-dsh-kubernetes` 把它当作 API server 的 socket：`list_pods` 在它上面说 HTTPS，`apply` 也是。
`aishell-dsh-huaweicloud` 永远收不到一条，因为任何一个值得配置的 AI Shell 都不会把云账号的 API 放在堡垒机
后面——而如果有人写了这样一条 `serviceRoute`，连接器就得忽略它，所以框架拒绝为一个接不了它的
连接器去走这一步（§8，`run` 第 3 步）。

**这两半都是量出来的，不是假设的。** `ssh2` 接受一条流作为 `connect({ sock })`——它的 README 把这
个模式写在「Connection hopping」这一节下——而 `forwardOut()` 交回一条 channel；一个把那条 channel
当作自己 `stream` 的 MySQL 客户端在它上面完成了握手，这就是协议连接器的全部主张，一行说完。
Kubernetes 客户端的 `portForward` 收 `input`/`output` 两个可写流与一个 `Readable`，是同一个想法的
服务端侧的三样东西。

**两个角色互不相识。** Kubernetes 连接器打开一次 port-forward 并交出流；它从不调用 MySQL 连接器，
也不知道 MySQL 存在。MySQL 连接器拿到一个 `Duplex`，从不知道是哪台 transport 产出的。`connectors`
是唯一同时点名两者的东西，而它按 `protocol` 点名——一台 transport 声明它承接哪个协议，一个协议连接器
声明自己的（`Connector.protocol`，§9）。

**`kind` 不参与那次查找，它也不是一跳被匹配的依据。** `kind` 在这份设计里只有一个意思：一个人配置
的 target 类型（`huaweicloud`、`kubernetes`）。一台 transport 被选中靠的是它实现的**角色**——`connect`；
一个协议连接器被选中靠的是协议名。资源自己的 `kind`（`rds`、`ecs`、`pod`）又是另一套词，而它在一次
查找里唯一出现的地方是最后一步的兜底（§8，第 4 步）。

**两者拿到的是不同的凭据。** 每一跳的 transport 拿到的是**它要进入的那个资源**的凭据——堡垒机的密钥、
集群的 kubeconfig，或该资源没有自己那份时用 target 的。protocol 拿到的是**被说话的那个资源**的凭据。
一条通道记得它是用**哪一条记录**打开的——资源的，还是 target 的——而它上面每一次 `exec` 都重读
**同一条记录**，而不是临时挑一条。所以那条记录的**身份**在打开时就定了；它的**值**在每次需要时
重读（§5.4），而这正是让一份续期后的 token 到达通道下一次操作的东西。

**一个协议连接器声明 `enrollment`、`parse` 与 `describe`，不声明 `probe`。** 它没有自己的连通性
——对端答不答取决于 transport。它也不声明 `targetOps`、不声明 `connect`，并且从不被选作某个
target 的 `kind`；它被注册，是为了让 `ResourceRef.protocol` 找到它。

### 6.1.1 `aishell-dsh-direct`——兜底的 transport

**一个本来就在 AI Shell 可达的网络里的资源，仍然需要一台 transport，而在没有别的东西服务这一跳时，
就是它。** 它全部的职责只有一件事：dial 一个地址，把流交回来。

```ts
const direct: Connector<{}> = {
  protocol: 'tcp',                          // 一个裸 socket 说的是什么
  label: { en: 'Direct connection' },
  enrollment: [{ method: 'none' }],         // 它自己没有凭据
  parse: value => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Network position' }, identity: { id: 'direct' } }),
  // 一条零跳路由会走到这里：没有跳，所以没有东西要转发到。
  async connect(_auth, ref, _next, upstream) {
    const endpoint = ref.endpoint
    if (endpoint === undefined || endpoint.host === undefined) {
      throw new ToolRefusal('NO_ENDPOINT', `nothing to dial for ${ref.id}`)
    }
    // 一条要把流往前带的跳，需要一台能在流里面开通道的 transport；这个连接器只会从本机 dial。
    if (upstream !== undefined) {
      throw new ToolRefusal('NO_ENDPOINT', 'this hop needs a transport that accepts an upstream, not a direct dial')
    }
    const stream = await dial(endpoint.host, endpoint.port).catch(error => {
      // 一次被拒绝或超时的 dial，正是这个设计能告诉调用方去修的那件事：
      // 地址是对的，网络路径不是。
      throw new ToolRefusal('NO_TRANSPORT', `cannot reach ${endpoint.host}:${endpoint.port} from here: ${error.message}`)
    })
    return { ops: [], stream, run: () => Promise.reject(…), close: () => { stream.destroy() } }
  },
}
```

**为什么它是一个连接器，而不是框架自己干的事。** 这个设计里其余每一条规则都是「连接器拥有一条连接
是什么，框架拥有它何时关闭」（§6.2）。一个自己 dial 的框架会是唯一的例外，而那个例外还得处理 TLS、
IPv6、超时，以及每一台 transport 都要做的其他选择——而且是在那段本该对任何系统一无所知的代码里。

**它声明 `{ method: 'none' }` 作为唯一的 enrollment，因为到达一个地址不是一份凭据。** 地址在一跳上
（`ResourceRef.endpoint`，§2.4）；让你用得上它的是「你在这个网络里」，而那没有任何连接器能验证、
也没有任何存储能保存。

**它是框架兜底时用的东西，而且只是兜底。** §8 第 4 步解析一条边的 transport 时，先找「持有这一跳
的那个 target」的连接器能不能开这个资源 kind 的边，再找 `protocol` 等于这一跳协议、且提供 `connect`
的那个连接器；都不存在时才选 `direct`。一个云账号里普普通通的数据库正是这种情况——它的 kind 没有被
任何连接器点名——而一台
SSH 跳在其连接器没装时也是这种情况，这正是 `direct` 拒绝 upstream 而不是假装自己是一台的原因：
一条想要 SSH 却拿到一个裸 socket 的路由，是被接错了，而 `NO_ENDPOINT` 在这一跳就说了出来，而不是在
对端才失败。

**那次拒绝是设计，不是遗漏。** 一台被要求接续一条流的 `direct`，是被选给了一条本该由别的东西服务
的边，而说出来，比静默地去做别的事要好。

**云连接器的 `targetOps` 不用它，而那是关于云连接器的事实，不是关于 `targetOps` 的。** 它们把
一个 HTTPS 请求签到公网端点上，并且永远收不到一条 `upstream`，因为没有任何云账号的 API 在堡垒机
后面。集群的 `targetOps` 是另一种情形：它的 API server 可能是私网的，而 `run` 在调用它之前会先走
`serviceRoute`（§6.1）。

### 6.2 一条通道是一个能力对象

`connect` 不返回流、不返回地址、也不返回任何框架能看进去的东西。它返回一个对象，那个对象持有
它打开的通道，并能在上面说话：

```ts
interface ConnectorChannel<Auth> {
  readonly ops: readonly OpSpec[]
  readonly stream?: Duplex
  run(auth: Auth, op: string, args: unknown, job?: JobWriter): Promise<unknown>
  close(): Promise<void>
}
```

这是宿主自己处理「调用方不可检视的资源」时用的形状：一个 `AgentHandle` 携带那个 agent 和它自己的
`dispose()`，而提供方在内部完成拆除。同样的分工在这里适用——框架拥有*何时*关闭，连接器拥有
*关闭意味着什么*。这正是让一个 Kubernetes 连接器能关掉 port-forward 底下的 WebSocket、让一个 SSH
连接器能只关掉一条转发通道而不拆掉与其它通道共享的那条连接的原因。

**框架只读它的一个成员，而且只读一次。** `stream` 在通道建立时被取走，交给一条路由的下一跳或协议
连接器（`connectStream`，§6.1）——从不存到句柄上，从不被工具返回，也从任何调用方拿得到的东西里
够不着。这个对象的其余部分对框架保持关闭，而那正是与 `AgentHandle` 类比的意义：暴露出来的，是框架
必须做的事，仅此而已。

**这也是 `stream` 可选的原因。** 一个 Kubernetes 的 `exec` 会话、一个类 `bash` 的前台工具、一条
连接器没有东西可交出去的通道——它们返回一个带操作、没有流的通道，而一条路由不能穿过它们。一台既有
自己的操作、又有一条流的 transport（一个既 port-forward 又列 pod 的集群）两者都声明。

**框架开一条边，框架就关它。** 连接器的 `close()` 只释放**它自己那条通道**，别的什么都不放：它
从不去关被交给它的 `upstream`，因为那不是它开的。所以 `connect` 返回的每一条通道都被框架按**开的
顺序**记着，并在开它的那件事落定时**逆序**释放——开成功了、开到一半失败了、操作结束了、句柄到期
了、会话被销毁了，都是如此。

**逆序不是约定，是唯一能行的顺序。** 第 *n* 条边的流，正是第 *n+1* 条边跑在里面的那台 transport；
先关第 *n* 条，等于把一条还活在上面的通道脚底下的 socket 抽走。而在一台会池化的连接器那里——§6.2
说的那条在几个转发通道之间共享的 SSH 连接——顺序错了，会拆掉别人还在用的连接。

**这一条规则让四种此前沉默的情形同时良定义**：

| 情形 | 这条规则推出什么 |
|---|---|
| 一条走了一半失败的路由 | 已经开出来的边逆序关闭，然后错误向上抛 |
| `run` 走一条 `serviceRoute` | 那些通道在操作落定时关闭，成功或失败都一样 |
| 一个被交给 `upstream` 的连接器 | 框架关它；连接器的 `close()` 只关它自己开的东西 |
| 一个句柄关闭 | 那次开启所获得的所有通道一起走，逆序 |

**框架自己持有那张栈，和它那张活句柄的 map 并列**，而它不触达任何调用方。§6.2 关于句柄暴露什么
的规则不变：通往一个资源的路上开的那些通道，是框架自己的账，不是 `exec` 够得着的东西。

### 6.3 引用点名一个资源；路由说怎么到达它

```ts
interface ResourceRef {
  readonly kind: string        // 'rds' | 'ecs' | 'pod' | 'host'
  /** 它自己那套系统用的名字——和 `ResourceRecord` 存成 `id` 的是同一个值，和一次枚举返回的也是
   *  同一个值。一个值一个词：一个引用和一条记录指的是同一个东西。 */
  readonly id: string
  /**
   * 这个名字所在的作用域，当名字本身不唯一时。
   *
   * **一个 pod 名字只在一个 namespace 里唯一，别处都不唯一**，所以 `prod` 里的 `mysql-0` 与
   * `default` 里的 `mysql-0`，是两个资源共用一个名字（§6.4）。Kubernetes 自己就有这个字段；
   * 这里不发明任何东西。
   *
   * 对每一个名字在 target 内唯一的资源缺席——一个数据库、一台主机——因为它没有的作用域，会是
   * 同一件事的第二种说法。
   */
  readonly namespace?: string
  /**
   * 这一跳 dial 到哪里，当它确实要 dial 时。
   *
   * 对调用方知道、而 transport 不知道的地址存在：一台堡垒机的公网主机名、一个云数据库的内网地址。
   * 对一个用别的方式到达的资源缺席——pod 是经集群 API 解析的 port-forward 到达的，画面里没有地址。
   *
   * 它在**引用**上、不在名册上，因为它属于一条路由跳（§2.4）。同一个数据库在一条路由上按地址
   * dial，在另一条路由上按名字到达。
   */
  readonly endpoint?: Endpoint
}

/** 一条边把字节送到哪。当资源自己的系统解析名字时，`host` 缺席（§2.4）。 */
interface Endpoint {
  readonly host?: string
  readonly port: number
}
```

**引用是调用方点名的东西；名册是 target 关于它知道的东西——而两边用同一个词来叫这个资源。**
`ResourceRef.id` 和 `ResourceRecord.id` 装的是同一个值，所以一次枚举的产出直接进一个引用、不需要
改名，而一次名册查找也不需要两套拼法之间的映射。早先的稿子一边用 `name`、一边用 `id`，让同一个
字符串以两个词出现，也给了实现把它们当成两件事的空间。

`openChannel` 收一个 `ResourceRef`，从那个资源的名册条目里读它的 `protocol`，并在调用方没有给的时候
读它缓存的 endpoint：

```
openChannel('hw-prod', { kind: 'rds', id: 'rds-prod' })
  → 名册条目：{ kind: 'rds', id: 'rds-prod', protocol: 'mysql',
                endpoint: { host: '10.0.3.7', port: 3306 } }
  → 路由（§6.3.1）被走一遍，或者为空
  → 最后一条边把字节送到那个 endpoint；协议 'mysql' 包起那条流
```

**`protocol` 从来不是一个参数。** 一个传 `protocol: 'mysql'` 的模型，是在把片刻之前从同一份名册读到
的东西复述一遍；而当它复述错的那天，调用会在远端以一个协议错误失败，而不是在本地以「那个资源不是你
说的那样」失败。一个资源只有一个协议；名册说它是哪个。

**一个名册里没有的资源无法被连接**，而那正是让其余每一步都良定义的东西。一个资源进入名册，靠被枚举
（§6.4）或被一个人添加（§12.2）。

### 6.3.1 路由是一串边

```ts
openChannel(target: string, resource: ResourceRef): Promise<Connection>
```

路由从 target 的配置里读出——一串有序的跳，可能为空——它不是模型给的参数，也不是
`openChannel` 的参数。两个各自到达同一个网络的主机是两个 target，每个有自己的路由（§2.2）。

**`serviceRoute` 进入 target 的网络；`route` 在它里面移动。** 对一个私有集群，链是
*堡垒机 → API server*，然后集群自己的连接器从那里 port-forward——一跳，而 port-forward 是那条
没有跳的边（§2.4）。对一个云账号则反过来：API 是公网的，所以 `serviceRoute` 为空，而 `route` 是
一个数据库所需要的东西。

**两者至多只有一个非空，而 `setRoute` 拒绝另一种。** 它们是对两个不同问题的回答——服务在哪、资源
在哪——而一个两者都需要的 target，等于说它的资源在某个既不是它的服务、也不是这台主机的地方后面，
而本设计里没有连接器能承载这个（`service-route`，§9.3）。在被写下时拒绝，胜过把两条接缝没有任何
定义的链拼在一起。

**每一跳拿到它自己的凭据，归档在它进入的那个资源下。** 一跳可以属于另一个 target
（`RouteHop.target`，§9.2），而一台堡垒机服务多个账号正是如此：那台机器被部署在其中一个里，其余
账号通过点名那个 target 到达它。

所以框架走一遍那个列表，一次开一条流。**每条边由服务「持有那一跳的那个 target」的 transport 打开；
框架只负责把流从一条带到下一条。**

```
serviceRoute  hw-prod / ecs/bastion-1   ssh，upstream = undefined
                                        进入 34.x.x.x:22，把字节送到 API server 的
                                        10.0.1.5:6443，交回一条流
route         （空——这个集群不需要；pod 经由 API 到达）
最后一条边    （没有跳）                该资源：protocol "mysql"，upstream =
                                        serviceRoute 的最后一条流
                                        → 在它里面开一次 port-forward，然后说 MySQL
```

```
route         hw-prod / ecs/bastion-1   ssh，upstream = undefined
                                        进入 34.x.x.x:22，把字节送到 j-2 的
                                        10.0.2.9:22，交回一条流
route         hw-shared / ecs/j-2       ssh，upstream = 第 0 跳的流
                                        在那条流里开 SSH，把字节送到 rds-prod 的
                                        10.0.3.7:3306，再交回一条
最后一条边    （没有跳）                protocol "mysql"，upstream = j-2 的流
                                        → 在上面说 MySQL
```

**最后一跳转发到正在被打开的那个资源，而正是这一点让「零跳路由」呈现为一条没有 `next` 的边。**
路由里没有东西 dial，所以资源自己的名册条目提供协议和 endpoint，然后为这个资源本身解析一台
transport（§8 第 4 步）——而那条边是**打开**这个资源，不是转发进它（§2.4）。

**当 `serviceRoute` 非空时，最后一跳的目的地是这个 target 自己的服务；否则是那个资源。** 这是本
设计中唯一一处告诉一台 transport「进入这台主机，带我去**它的 API**」，而一个私有集群正需要它：
API server 的地址就在集群自己的凭据所持有的那份 kubeconfig 里，所以没有任何东西被存两遍（§9.2）。

**一条边就是 `(auth, ref, next?, upstream?) → 流`，而这就是全部契约**（§6.1）。`ref` 是要进入的那个
资源——它的凭据、以及在哪 dial 它；`next` 是字节要去的地方，当没有东西要转发时缺席。关于一台
transport 别的什么都不规定，因为别的什么都不需要：它内部做什么——SSH 的 `direct-tcpip`、一次
Kubernetes port-forward、一个裸 dial——给了 upstream 就从那里开始，没给就从本机开始。

```ts
connect?(auth: Auth, ref: ResourceRef, next?: ResourceRef, upstream?: Duplex): Promise<ConnectorChannel<Auth>>
connectFor?: readonly string[]
```

**`connectFor` 让「持有者自己的 kind」不再自动成为对拓扑的断言。** 没有它的话，按持有者 kind 的
查找会把云账号里的每一跳都交给云连接器——到机器的 SSH 边、到数据库的 MySQL 边——然后在它们上面
全部失败，因为签一个请求开不出 socket。

**一个连接器点名的 kind 是全局的，每个名字本身就说明它归谁。** 一个资源 kind 在所有连接器之间唯一
——这也正是 Terraform 与 Kubernetes 都遵守的规则，一个类型带着自己的 provider 或组——所以一跳靠
资源自己的名字解析，从不过问是哪个 target 列的它。云把它的集群里的 pod 归为 `huaweicloud-cce-pod`；
Kubernetes target 把自己的归为 `pod`。两个名字都不可能由两个连接器产出，而正因如此，这次查找才是一次
名字匹配，而不是一次对上下文的搜索。

**一个到不了目的地的 `connect` 抛 `ToolRefusal`，不是一个裸 `Error`**，所以失败带着
`NO_TRANSPORT` 和一条补救（§8.2）。一个没人管的 `ECONNREFUSED`，告诉模型的是操作系统说了什么，
而不是这个设计能拿它怎么办。

**零跳路由上 `next` 缺席，而那是关于 transport 的事实，不是契约的洞。** 一条有跳的边**转发**——
`ref` 是它开进去的那台机器，`next` 是它让那台机器去到达的东西。一条没有跳的边不需要转发：
`direct` 对 `ref` 自己的地址开一条 socket，而 Kubernetes 的 `connect` 对 `ref` 自己的 pod 与端口开
一次 port-forward（§2.4、§9.6）。交给这两者任何一个 `next`，都会是它们用不上的目的地。

**`next` 是一个 `ResourceRef` 而不是一个 `Endpoint`，因为目的地并不总是一个地址。** 一条 SSH 边
转发到 `next.endpoint.host:next.endpoint.port`，没有它就拒绝。对一条需要名字而不是地址的边——
一个 Kubernetes 集群被当作另一个 target 路由里的中继，而 port-forward 协议反正做不到
（§9.6）——`next.id` 在那里，`next.endpoint.host` 不在。交给一台 transport 一个 `Endpoint` 会丢掉
名字；交给它一个裸的 `{host, port}` 又会丢掉一条路由说「这个 pod、这个端口」的能力。

**一条 `serviceRoute` 的最后一跳由框架解析 `next`，而不是由 transport。** `next` 是
`{ kind: <target.kind>, name: <target.label> }` 而没有 `endpoint`，框架在调用 `connect` 之前把它
填上：它向**被进入的那个 target**的连接器——通过 `describe` 的姊妹方法 `serviceAddress`（§9）——
问那个服务在哪里监听。所以 `aishell-dsh-ssh` 从来不必知道一个 Kubernetes API server 是什么：它收到
`{ host: '10.0.1.5', port: 6443 }`，和任何别的目的地一样。

```ts
/** 这个 target 自己的服务在哪里监听。在一个服务位于固定的公网端点、由它自己 dial 的连接器上缺席，
 *  或者在一个没有服务的连接器上缺席。 */
serviceAddress?(auth: Auth): Promise<Endpoint>
```

只有声明了 `serviceAddress` 的连接器才能当一条 `serviceRoute` 的终点，而 `setRoute` 在这条路由被
写下时就检查这一点（`service-route`，§9.3）。一个云连接器不声明它——它的 API 是一个它对之签名的公网
URL，而不是一个被 dial 的 socket——而正因如此，一个云账号上的 `serviceRoute` 被拒绝。

**一个答不上来的 `serviceAddress` 抛 `ToolRefusal('NO_ENDPOINT')`，不是一个裸错误。** 它在任何一条边
被打开之前运行（§8，`run` 第 3 步），所以没有任何活着的管道要收尾——而它点名的正是 code 说的那件事：
这个服务存在，而 AI Shell 没有它的地址。一份 `cluster.server` 缺失或解析不出来的 kubeconfig 就是这种
情形；一个还没产出 kubeconfig 的 exec 凭据插件也是。拒绝的消息指向这个 target 的凭据，因为那个地址
从来只从那里来（§6.3.1）。

**它是 `NO_ENDPOINT` 而不是 `NO_TRANSPORT`**，因为两者回答的是不同的问题：`NO_TRANSPORT` 说没有
已安装的连接器能开这条边，而在这里那是假的——地址已知的话，这条边是开得出来的。把两者折在一起，会
把一个模型送去检查一个**凭据只是不完整**的 target 上装了哪些连接器。

**框架恰好读一次 `channel.stream`，而且只是为了把它往下传。** 那是能力对象外面被看过一眼的唯一
一处（§6.2 其余部分对它保持关闭），而这也是那个字段存在的原因。

**一条零跳路由需要为资源本身解析一台 transport**，因为路由里没有东西开一条进入它的边：持有它的
那个 target 的 kind 所对应的连接器必须提供 `connect`，或者 `direct` 从本机直接 dial 它的 endpoint
（§8 第 4 步）。

**一次失败的路由，整条被记录。** 一次失败的开启所记的 `connect.changed` 带着失败的那一跳，因为
「够不到 `rds-prod`」与「够不到堡垒机」是两个不同的问题、要找不同的人。

### 6.4 模型编不出名字，所以 target 把东西列出来

工具是固定的，没有哪一个负责列资源——一个参数随 kind 变化的工具，代价会超过它省下的。
（`targets_route` 写一条路由，§9.4；它什么都不列。）
所以枚举是一个操作：

```
hw-prod  → targets_run('hw-prod', 'list_rds', { region })
         → [{ kind: 'rds', id: 'rds-prod', protocol: 'mysql',
              endpoint: { host: '10.0.3.7', port: 3306 } }]
```

**某个操作是不是「列表」不是框架认识的一个标志。** 连接器声明操作，每一个自己决定返回什么；模型
读目录，调用一个，拿到一些条目，其 `kind` 与 `id` 足以填一个 `ResourceRef`。

**一个返回资源的操作返回 `ResourceRecord` 条目**，而框架在它们回来时把它们归档进该 target 的名册
（§8，`run` 的第 4 步）。protocol 与 endpoint 就是从那里来的——同一次调用既告诉了模型一个名字，
也告诉了框架怎么到达它，而两者之后都不必再被重复。

**归档是合并，不是替换，而合并的键是 `(kind, namespace, id)`。** 一个带着相同三者的条目到达时，
用它携带的每一个字段取胜，并**保留它没有携带的字段**：一次枚举报出地址（有些服务还报 protocol），
而一条路由登记一个人为某一跳给定的 protocol。两个写入者都没有对方的字段，所以替换会让它们互相擦掉
对方的工作——之后再枚举一次就丢掉了路由登记的 protocol，而它本应让那张凭据表单变得可达。

**`namespace` 在键里，因为一个 pod 名字本身不唯一。** `prod` 里的 `mysql-0` 与 `default` 里的
`mysql-0` 是两个不同的 pod，而一个 `(kind, id)` 的键会让第二次列举覆盖掉第一次。别的每一个 kind
都让这个字段缺席，所以它们的键不变。

**同一个三元组也是凭据的键**（`resource/<target>/<namespace>/<id>`，§5.1）：两个连名册都分不开的
pod，也不可能各有各的密码。

**一条路由跳也以同样的方式归档它的 protocol**，而它是另一个唯一的写入者（§9.3，`setRoute`）。
一台 ECS 被枚举时不带 protocol（§2.4），当有人把它点名为一条入口时它才有——而那也正是它的凭据表单
变得可达的时候，因为表单靠那个 protocol 找到自己的字段（§12.2）。两个写入者、一条合并规则，谁都不
会擦掉另一方的 protocol 或地址。

---

## 7. 操作

```ts
interface OpSpec {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
  readonly isReadOnlyCall?: (args: unknown) => boolean
  readonly args: JsonSchemaNode
  readonly output: JsonSchemaNode
  readonly runsOn: 'target' | 'channel'
  readonly background?: boolean
  readonly concurrent?: boolean
  readonly render?: (args: unknown, value: JsonValue) => ContentBlock[]
  readonly presentationMeta?: (args: unknown, value: JsonValue) => JsonValue
}
```

**`readOnly` 属于声明，不属于调用。** 传 `(handle, op, args)` 的模型从不说明它做的事会不会改变
状态；那是连接器在列出该操作时说的，而闸读的就是那个。连接器不会被一个声称自己操作安全的模型
骗着做写入。

**它只回答一件事：这个操作是否让每一个被管理的系统保持原样。** 一个云上的对象、一个 Kubernetes
对象、数据库里的一行——任何别的参与方能观察到的状态。操作把自己的工作文件放在哪里，不属于这个
问题：`terraform_plan` 往这台机器写 `.terraform/` 和 plan 输出，却一个资源都不改变，所以它是读。

**`isReadOnlyCall` 是给「一个布尔描述不了」的那唯一一种操作准备的。** 一条通用的签名请求没有单一答案：
`GET /v1/servers` 是读，`DELETE /v1/servers/x` 不是。这种操作声明 `readOnly: false`——它*可能*写——并通过
这个成员逐调用作答；闸在问 `writable` 之前，先拿这次调用的参数来问它。

**它是问连接器的，从不由框架去核实**，这与 §17.1 给 `readOnly` 本身定的位置一致：连接器仍然是「它对外
说什么」的唯一权威。它必须是纯的、同步的，只读 `args`——一个靠先发一个网络请求来挣得自己权限的函数，
就是一道有洞的闸。抛异常、返回非布尔、或成员缺席，一律算写，所以闸的默认永远不会是「放行」。

**它对模型不可见。** 不论有没有它，模型读到的 `ops` 目录逐字节相同，因为 §9.2 的序列化会丢掉函数；
这个决定留在框架里。这与宿主自己的 `isConcurrencySafe(args)` 同构——那一个同样从不发给模型。

**`runsOn` 与 `background` 正交。** 一个说*在哪*，另一个说*答案什么时候到*。

**`concurrent` 不由 `readOnly` 蕴含。** 一个走游标、开着事务、或占着一条连接的读，即使不改变任何
东西也是有状态的，而两个这样的调用在同一流上交错会互相破坏。量过：

```
同一句柄, query+query        可以并行      (concurrent: true)
同一句柄, exec+exec          必须串行      (concurrent: false)
同一句柄, scan+scan          必须串行      (readOnly，但有状态)
不同句柄, exec+exec          可以并行      (不同的流)
未知操作                      必须串行      (fail closed)
```

**「必须串行」靠的是宿主的调度，不是本框架加的一把锁。** 宿主把一批工具调用当作被排他屏障隔开的
并行池来跑（`dsh-tools` 的 `runGroup`）：一个分类器回答的不是精确的 `true` 的调用，单独跑，而且要等
它前面那个池排空。所以上面那个串行的情况，是宿主**在一批之内**一次只跑一个 `targets_exec`。

**这比一把锁要窄，而那个差别要紧。** 两个会话是两批；宿主对哪一批都不知道。一条跨会话共享的句柄
——不可能，因为句柄属于打开它的那个会话——和两个会话对同一个目标动手，而那很平常，两者会同时跑。
所以两个 `concurrent: false` 的操作在**不同**句柄上是真正并行的，而那是对的：它们不共享任何流。

**唯一需要锁的地方是凭据**，§5.4 有它，因为那个资源按设计就是跨会话共享的。

### 7.1 schema 是宿主强制的那个子集

`OpSpec.args` 与 `output` 是 `JsonSchemaNode`——宿主的类型，不是 `Record<string, unknown>`。宿主用
`assertSupportedJsonSchema` 校验每个工具的参数与每个工具的输出，而它对**不执行**的关键字是拒绝
而不是忽略。量过：

```
pattern   拒绝   minimum  拒绝   format   拒绝   minItems   拒绝
```

活下来的是结构核心：`type`、`oneOf`、`properties`、`required`、`additionalProperties`、`items`、
`enum`、`const`，以及那些注解。所以连接器用 `{ type: 'integer', enum: [50, 100, 500] }` 来约束
`log_lines`。

**注意两套 schema 方言。** `defineTool` 的 `output.schema` 收的是 author-facing DSL，其中「必需」
写成属性上的 `required: true`；`assertSupportedJsonSchema` 收的是原始形式，其中「必需」写成
对象上的 `required: [...]`。一个用另一种拼法写下去的连接器，会在注册时抛异常。

### 7.2 两套词汇不可互换

| schema | 服务于 | 词汇 |
|---|---|---|
| `Enrollment.form.schema` | 一个人填写的凭据表单 | schemastery，用 `toJSON()` 序列化 |
| `OpSpec.args`、`OpSpec.output` | 模型调用的操作 | **`JsonSchemaNode`，宿主那个子集** |

凭据表单用 schemastery，因为设置界面读的是它：`SettingsSchemaService.rehydrate` 从 `toJSON()`
重建一个节点。操作 schema 用 JSON Schema，因为到达模型的就是它：宿主的 `ToolSchema.parameters`
*就是*一个 JSON Schema 对象，原样作为提供方的 `input_schema` 发出。一个翻译层会是一个约束被悄悄
丢掉的地方。

### 7.3 跨过边界的是值

连接器的 `run` 与 `Channel.run` 返回该操作 `output` schema 形状的值。`ToolDefinition.execute` 的
契约恰好就是这个——「只返回它的规范无损 JSON 值」——而宿主校验它、再经 `output.render(args, value)`
渲染。

`render` 是可选的。它的缺席有明确含义：该值的 JSON，对每个操作都正确，对大多数也足够。一个值得
好好读的操作——一个 pod 列表、一份 plan diff、一段日志——提供它，而那是展示知识唯一住的地方。

**服务同样答规范值。** `runTarget` 与 `runOnChannel` 返回 `unknown`——那个值——而不是 `ToolResult`，
后者是宿主的类型、由宿主产出。一个想要渲染结果的调用方，得反过来解析模型的内容才拿得到数据。

### 7.4 大结果是宿主的问题，而它已经解决了

一次对着一张很大的表的语句，可能产出比一个上下文窗口大得多的结果。**本框架不实现截断、分页、
或一个 token 预算**——宿主在 `dsh-spill-policy` 里做了，对这个进程里的每一个工具。

```
config:
  - name: '@deepseek-ai/dsh-spill-local'
  - name: '@deepseek-ai/dsh-spill-policy'
    config: { maxInlineTokens: 12500 }
```

挂上那个策略，会把一个过大的文本/图片结果换成保留的头尾，加上一条通往完整结果的路径：

```
<保留的头/尾预览>

(Omitted N bytes. Full formatted result stored at: /…/session-…/…-targets_exec.txt.
 Use read with offset/limit, or grep this path to search within it.)
```

**连接器写一个普通的值，对大小什么都不做。** 它不截断、不数 token、也不知道预算——策略在工具结果
建好之后跑，对所有工具一视同仁，而一个先截断的连接器会与它抢活。连接器绝不能做的一件事是**流式
返回**它的结果：策略作用于一个已经落定的值，所以一个答案真正无界的操作属于 `background: true`
（§10），那里宿主的任务环有它自己的保留策略。

**AI Shell 没有挂策略时没有上限**，而那是配置选择，不是本设计的缺口：同一个缺席会影响 `bash`、
`read` 以及这个进程里每一个其他工具。

---

## 8. 闸

一个权限判定、一个连接步骤、两个执行器。

**会话不是其中任何一个的参数。** 它是调用所运行的那个上下文（§9.3）。一个层层传递的参数会是一道
带洞的闸：任何一层忘了传，就会读到另一个会话，并放行真正那个会话拒绝的调用，而这种失败是
不可见的——调用成功了，只是在错误的权限下。

```
authorize(offered, session, target, op):
  1. op 是 `offered` 里的一个                    否则  UNKNOWN_OPERATION
  2. op.readOnly，或 writable(session, target)   否则  READ_ONLY
```

**`readOnly` 只回答一个问题：这个操作是否让每一个被管理的系统保持原样。** 一个云上的对象、一个
Kubernetes 对象、数据库里的一行——任何别的参与方能观察到的状态。操作把自己的工作文件放在哪里，
不属于这个问题的一部分：`terraform_plan` 往这台机器上写 `.terraform/` 和 plan 输出，而它不改变
任何资源，所以它是读。

这条线两个方向都要紧。一个读在只读会话里跑，因为调查正是只读会话的用途——模型在向人索取写权限
之前跑一次 plan，也正是人据以判断要不要给的东西。一个更改需要那次授予，因为被销毁的资源通常回
不来。

**`offered` 由走到闸的那条工具提供**，而由哪份清单来当，不是闸决定的：

| 工具 | `offered` | 为什么 |
|---|---|---|
| `run` | 该 kind 的 `targetOps` | 目标直接执行它 |
| `exec` | **句柄的** `ops` | 通道执行它，而一个被协议包起来的通道，提供的是它那个协议的清单 |

一个按目标去查操作的版本，会对每一个被协议包起来的通道把 `exec` 判错：`sql` 只由通道提供，
别的什么都不提供，所以一个按目标键的查找永远会说「未知操作」。

**`targets_route` 不走这道闸**，而同一条线在这里再画一次：一条路由不改变任何资源，所以
`writable`——一个关于操作被管理系统的权限——对它没有话说。它改由人确认（§4.2），那是另一种
机制，问的是另一个主体。

```
openChannel(target, resource):
  1. 目标存在                                     否则  UNKNOWN_TARGET
  2. 名册里有这个资源                              否则  UNKNOWN_RESOURCE
  3. 每一跳的资源都在它点名的那个 target 的名册里    否则  UNKNOWN_RESOURCE
  4. 每条边都能解析到一台 transport                 否则  NO_TRANSPORT
  5. 每一跳的凭据都存着、以及需要认证时资源本身的     否则  NO_CREDENTIAL
  6. 名册里的 protocol 存在时：
       有连接器服务于它                             否则  NO_PROTOCOL
  7. 走这些路由，每条边开一条流：
       这个 target 有 `serviceRoute` 时先走它，再走 `route`；
       两者都没有时直接打开这个资源
  8. 记录 connect.changed
```

**第 7 步先走 `serviceRoute`、再走 `route`，在这个 target 有的那一条上停下。** 它们是二选一的，
不是叠加的（§2.2）：一个 target 的资源要么经本机与 `route` 到达、要么经它的服务与 `serviceRoute`
到达——从不会两条都走。所以两者恰好只有一个非空，而它后面的那条边把结果送到这个资源。

**最后一条边是**打开**这个资源，不是转发进它。** 零跳路由有一条没有 `next` 的边；有跳的路由则以
「那些跳的目的地就是这个资源」结束。两种情形的结果，都是一条通往所请求之物的流（§2.4）。

**第 3 步拿每一跳去核对「它点名的那个 target」的名册**——跳自己的 `target`，或者它没点名时那个起始
target。这正是让一条经过某个账号堡垒机的路由能服务另一个账号的东西：堡垒机在 `hw-shared` 的名册里，
所以一条点名 `hw-shared` 的跳在那里被核对。

**第 4 步问的是「哪个连接器开这条边」，按这个顺序：**

```
1. 在 connectFor 里点名了这个资源 kind 的连接器，无论这一跳写在哪个 target
                                          （云账号 → huaweicloud-cce 与 huaweicloud-cce-pod）
2. 服务「持有这一跳的那个 target」的 kind 的连接器，当它根本没声明 connectFor
                                          （kubernetes → 对 pod 做一次 port-forward）
3. 一个 `protocol` 等于这一跳 protocol 的连接器，当它提供 connect
                                          （ssh → aishell-dsh-ssh）
4. 当这一跳的资源有一个可 dial 的 host 时，aishell-dsh-direct
```

**`connectFor` 让「持有者自己的 kind」不再自动成为对拓扑的断言。** 没有它的话，按持有者 kind 的
查找会把云账号里的每一跳都交给云连接器——到机器的 SSH 边、到数据库的 MySQL 边——然后在它们上面
全部失败，因为签一个请求开不出 socket。

**被声明的 kind 是全局的，名字本身就说明它归谁。** 一个资源 kind 在所有连接器之间唯一，这正是
一跳能不看「是哪个 target 列的」就解析出来的原因：云把它的集群里的 pod 归为 `huaweicloud-cce-pod`，
Kubernetes target 把自己的归为 `pod`，而每个名字在任何地方都只有一个含义。这也正是 Terraform 与
Kubernetes 都遵守的规则——一个类型带着自己的组，而不是从上下文里借一个含义。

**按协议查找的那一条也要求「当它提供 connect」，而且不是多余的。** `aishell-dsh-mysql` 声明
`protocol: 'mysql'` 却只实现 `connectStream`；一条只按协议匹配的规则会交给它一条要它开的边，而它会
以一种看起来像「路由坏了」、实际上像「查找错了」的方式失败。那个字段说这个连接器说什么；
`connect` 说它能不能开一条边。两者都必需，而它们回答的是两个不同的问题。

**第二条让一个 pod 可达，第三条让一台 ECS 能当跳用。** 一个 pod 没有地址、也没有自己的 transport；
持有它的集群有，所以服务 `kubernetes` 的那个连接器打开 port-forward。一台 ECS 被枚举时不带
protocol，而它的 kind（`ecs`）没有被任何连接器点名，所以写路由的人点名它上面说什么
（`RouteHop.protocol: 'ssh'`），查找就按那个名字找到 `aishell-dsh-ssh`。三条都不是在问**「正在被连接
的那个 target」**——查找是**逐条边**地对着「持有*那条边*的那个 target」做的。

**经第 1 条到达的集群在那里结束这条路由，不能成为一条路由中间的跳。** 它的 `connect` 对 `ref` 的
pod 与端口开一条 port-forward，而 port-forward 没有地方可以继续转发——所以它没有 `next`，也无法把
一条流带到更远的资源（§2.4、§9.6）。一条把集群列在中间的 route，会是在要求一跳 Kubernetes API
做不到的事。

**一个不提供 transport 的 target 会落到下一条，而不是造成一次拒绝——而那正是这些规则被这样排序的
全部理由。** 一对 AK/SK 签的是 HTTPS 请求；它打不开一条 TCP 连接，所以服务 `huaweicloud` 的那个
连接器在第 1 条上落选，查找继续走到第 2 条。一个在开头就把起始 target 的 kind 查一次的版本，会对
每一个云目标在它路由里的堡垒机被考虑之前就回答 `NO_TRANSPORT`。

**第三条，正是让一个直连数据库成立的东西。** 一个云连接器永远不是 transport（§9.6），所以一条通往
云账号里数据库的零跳路由，既没有服务它 kind 且带 `connect` 的连接器，也没有协议可查；`direct` 从
本机 dial 它枚举时缓存的 endpoint（§6.1.1）。

**第 1 到 6 步都是检查；第 7 步是唯一获取东西的一步。** 一个在打开管道*之后*才校验协议的
`openChannel`，可能带着一条活着的管道失败，然后得有人来决定谁来关它。这样安排，那种局面不会出现
——而第 7 步**确实**开出来的每一条边，都在后面某条边失败时由 §6.2 的规则释放，所以一次失败的开启
也什么都不留下。

**`openChannel` 不查 `writable`。** 句柄是一条路，只读会话用一条路来调查。句柄*能做*什么由
`authorize` 决定。

```
run(target, op, args):
  in call context: session
  1. authorize(connectorOf(target.kind).targetOps, session, target, op)
     // 一个 target 总是有 kind：只有带 kind 的连接器才能被配置成目标
  2. 该 kind 需要凭据时，读取它                     否则  NO_CREDENTIAL
  3. target.serviceRoute 为空 ?
       否 → 连接器必须声明 `serviceAddress`                 否则  NO_TRANSPORT
            且它的 `run` 必须能接一条 `upstream`              否则  NO_TRANSPORT
            从 `serviceAddress(auth)` 解析最后一跳的 `next`：
              答得上来 → 走一遍它，把最后那条流交给 `run`
              答不上来 → NO_ENDPOINT（还没有任何管道被打开）
       是 → 不带 upstream 调用 `run`
  4. op.background ? 起一个任务（§10） : 当场执行
  5. 返回了资源的操作：把它们归档进该 target 的名册（§6.4）
  6. 逆序关闭第 3 步开的那些通道（§6.2）
  7. 记录 op.finished —— ran，或 failed，带该操作自己的错误

exec(handle, op, args):
  in call context: session
  1. 有一条活着的句柄用这个 id                     否则  HANDLE_NOT_FOUND
     且它属于本会话                                 否则  HANDLE_FOREIGN
  2. authorize(handle.ops, session, handle.target, op)
  3. 再次读取该通道的凭据                           否则  NO_CREDENTIAL
       handle.credential 存在时是资源的；否则是 target 的
  4. op.background ? 起一个任务（§10） : 当场执行
  5. 记录 op.finished —— ran，或 failed，带该操作自己的错误
```

**第 3 步是一个私有集群所依赖的东西。** `run` 是一个作用在 target 自己服务上的操作，而那个服务可能
只住在堡垒机够得到的地方（§2.2）。在调用之前走一遍 `serviceRoute`，用的是和 `openChannel` 同一套
机器，只是最后那条流交给 `run` 的 `upstream` 参数，而不是交给一个协议连接器。那条流瞄准的目的地
来自 `serviceAddress(auth)`——连接器自己的回答，从它被给到的那份凭据里读出来——因为框架不可能知道
一个集群的 API server 在哪，也绝不能从第二份存储的副本里学到它（§6.3.1）。

**第 3 步的拒绝是给那个接不了流的连接器的。** 一个 `serviceRoute` 写在 `run` 不带 `upstream` 参数的
连接器的 target 上，是连接器兑现不了的配置，而 `NO_TRANSPORT` 在调用处说出来，而不是让连接器静默地
去 dial 一个它够不到的私网地址。`setRoute` 在被写下时也拒绝同一个组合（§9.3，`service-route`），
所以这一支是兜底，而不是人发现问题的常规途径。

**空的 `serviceRoute` 完全跳过第 3 步**，这正是云账号上的 `list_rds` 仍然从本机签一个请求、什么都不
走的原因。

**第 6 步关闭第 3 步开的东西，而它在出去的每一条路上都跑。** `run` 是一个操作，不是一条句柄：没有
任何东西为下一次调用留着，所以一条 `serviceRoute` 的通道，寿命正好等于走它的那次调用。关闭是逆序的
（§6.2），而第 4 步失败也照样会走到它——一个抛了异常的 `terraform_apply`，不能在它身后留下一条开着
的 SSH 连接。后台操作是唯一一个「活干过了这次调用」的情形，所以它的通道由那个任务持有，在任务落定时
释放（§10）。

**在 `aishell-dsh-oidc` 存在之前，每一条记录都是匿名的，而那是一个状态，不是一个缺陷。**
`identity()` 缺席，那条串起来的读取回答 `undefined`，也不会编一个名字去填这个缺口。§9.5 把那个插件
定为可选，正是为了让 AI Shell 可以在没有登录的情况下跑；它放弃的是归属，而链路用「把这个字段留空」
说出了这件事。

**`actor` 在写 `op.finished` 时读，来自 `ctx.get('oidc')?.identity()?.subject`。** 服务与登录都是
可选的（§15），所以这次读取是一串 `?.`，而一个缺席的会产出没有 `actor`，而不是一次失败。在写记录
的那一刻读它、而不是从一开始就带着它，正是 §9.5 所要求的：记录应当说出工作是结束时挂着谁的名字。

**记录在出去的每一条路上都写，包括那条抛出异常的路。** 没有它，`result: 'failed'`（§11.1）就根本
不会有生产者：每一个失败的操作都不会留下任何记录，而失败的恰恰是将来会有人问起的那一些。所以记录
写在 `finally` 里，当 `run` 或操作抛出时带 `failed` 与该错误的消息。

**在操作开始之前发生的拒绝刻意走不到它。** 一条不属于本会话的句柄、一个本会话无权执行的操作、一个
没有凭据的目标、一条连接器接不了流的 `serviceRoute`——没有一个属于「操作失败」。它们在操作开始
之前就被拒绝了，而拒绝才是 `op.finished` 的 `refused` 那一支所管的；§8.1 说明哪些被记录、哪些不被
记录。

**缺凭据是在用的那一刻被拒绝，不是一个挡住创建的状态。** 一个没有凭据的目标完全是个好目标：
出现在列表里、可编辑、带着它的操作。它做不到的是跑任何东西。

**只有当 enrollment 要求一份凭据时，才读它。** 一个唯一的 enrollment 是 `{ method: 'none' }` 的
连接器，说这套系统只靠网络位置到达，而它没有东西可读、也没有东西可缺。`aishell-dsh-direct` 就是
这种；任何一个接受未认证请求的 target kind 也是。

### 8.1 拒绝要点名谁能修它

每一条拒绝都由人修好，而一个只被告知「只读」的模型会去重试。每一次拒绝都带两样东西，而它们
回答的是两个不同的读者：

| `code` | `message` |
|---|---|
| `READ_ONLY` | ``k8s-prod` 在当前会话中为只读，所以 `exec` 没有执行。请人允许写入它——会话的开关，或该目标的那一行——然后再调用。`` |
| `NO_CREDENTIAL` | ``hw-prod` 没有凭据。调 `aishell__target_credential`，让人补一份，然后重试。`` |
| `NO_CREDENTIAL`（资源） | ``hw-prod` 能到达 `rds-prod`，但没有它的密码。为 `rds-prod` 调 `aishell__resource_credential`，让人补一份，然后重试。`` |
| `NO_CREDENTIAL`（某一跳） | ``hw-prod` 进不去 `bastion-1`：没有为它存任何 SSH 密钥。为 `bastion-1` 调 `aishell__resource_credential`，让人补一把，然后重试。`` |
| `CREDENTIAL_REJECTED` | ``hw-prod` 的凭据被拒绝了。请让这位用户在目标设置里换一份。`` |
| `FORBIDDEN` | ``Huawei Cloud 答了 403，所以这次请求不被允许：……检查账号的 IAM 策略、请求所针对的 project，以及——对对象存储而言——URL 的域名形式。`` |
| `CONNECTOR_NOT_INSTALLED` | ``ali-stg` 用的是 `aliyun` 连接器，它没有安装。请让这位用户安装它。`` |
| `UNKNOWN_TARGET` | ``没有名为 `hw-prod` 的 target。用 `targets_list` 列出来——它可能已经被移除了。`` |
| `LABEL_TAKEN` | ``另一个 target 已经用了 `hw-prod`。换一个名字，或者改那一个，而不是再建第二个。`` |
| `UNKNOWN_RESOURCE` | ``hw-prod` 不认识 `rds-prod`。先列出它能到达什么——`list_rds`——或者请这位用户把它加进去。`` |
| `UNKNOWN_OPERATION` | ``hw-prod` 不提供 `rotate_key`。它的操作在 `targets_list` 那一行上。`` |
| `NO_ENDPOINT` | ``hw-prod` 能到达 `rds-prod`，但没有地址可 dial。再列一次——`list_rds`——好让它学到它的地址。`` |
| `NO_ENDPOINT`（这一跳接不了 upstream） | ``这一跳需要一台能在流里面开通道的 transport，而 `direct` 只会从本机 dial。安装它协议对应的连接器——一台主机是 `ssh`。`` |
| `NO_ENDPOINT`（没有服务地址） | ``k8s-dr` 的 kubeconfig 没有说它的 API server 在哪，所以它的 `serviceRoute` 没有地方可指。请让这个人检查那份凭据。`` |
| `NO_TRANSPORT` | ``hw-prod` 从这里够不到 `10.0.3.7:3306`，而它没有路由。如果那个资源在一个私有网络里，用 `targets_route` 给它配一条。`` |
| `NO_TRANSPORT`（某一跳） | ``bastion-1` 进不去：没有任何已安装的连接器能对它开一条连接，而它也没有可 dial 的地址。检查这个 target 路由里的那一跳。`` |
| `NO_PROTOCOL` | ``k8s-prod` 能到达 `mysql-0`，它的名册条目说 `mysql`，但 `mysql` 连接器没有安装。请让这个人安装它。`` |
| `PROTOCOL_MISMATCH` | ``bastion-1` 没有像一台 SSH 服务器那样作答。这条路由说这一跳是 `ssh`；如果这台机器说的是别的，改掉那一跳的 protocol。`` |
| `ROUTE_RESOURCE` | ``hw-prod` 的名册里没有 `bastion-9`。先跑 `list_ecs`，让枚举把它归档进来，然后重新设置这条路由。`` |
| `ROUTE_PROTOCOL` | ``bastion-1` 哪里都没有 protocol：跳上没有，名册条目里也没有。写路由的时候说出它上面跑什么——一台主机是 `ssh`。`` |
| `ROUTE_PROTOCOL`（还没写路由时） | ``ecs-d4aa` 还没有 protocol，所以没东西说明它的凭据是要认证什么。写进一条路由——`targets_route`，主机填 `protocol: 'ssh'`——那一跳会把它归档，然后再问一次。`` |
| `NO_ENROLLMENT`（不需要凭据的 protocol） | ``tcp` 是不带凭据就能到达的，所以 `bastion-1` 没有东西可收集。`` |
| `ROUTE_HOP` | ``这条路由点名了 `hw-stg`，而它不是你用得到的 target。检查那个 label。`` |
| `ROUTE_CYCLE` | ``这条路由绕回了 `hw-prod`，也就是它被写下时所属的那个 target。一条入口必须通向别处。`` |
| `SERVICE_ROUTE` | ``hw-prod` 不能有服务路由：它的连接器的 `run` 自己 dial API，而且它没有声明服务地址。请让这个人确认这个 target 的 API 是不是真的私网。`` |
| `HANDLE_NOT_FOUND` | ``h-1` 不是一条活着的句柄。它可能已经被关闭——句柄空闲 15 分钟后会结束——或者它的会话已经结束。用 `targets_connect` 再开一条。`` |
| `HANDLE_FOREIGN` | ``h-1` 属于另一个对话。用 `targets_connect` 开你自己的。`` |

**一次拒绝，当它是关于目标或操作的事实时被记录，当它是关于调用方请求的事实时不被记录。**
`READ_ONLY`、`NO_CREDENTIAL` 与 `CREDENTIAL_REJECTED` 被记录——将来有人会问那份数据为什么从来没
拉过。`HANDLE_FOREIGN`、`HANDLE_NOT_FOUND` 与 `UNKNOWN_OPERATION` 不被记录：它们说的是调用方点了一个
不存在的东西，而一条塞满这些的链路，是关于一个 bug 的噪音，而不是关于某个系统的事实。

`UNKNOWN_TARGET` 与 `UNKNOWN_RESOURCE` 落在两者之间，且只在那个主体存在时被记录——一个被人一秒前
删掉的目标值得一行；一个模型编出来的字符串与一个打错的字无法区分，记下它会让一个糊涂的调用方向
链路里写任意行。

**消息是给模型的；code 是给代码的。** 模型读那个句子，从里面得知下一步——不是从系统提示里，
因为写进 prompt 的规则会在一个工具或一种状态改名时过期，而由拒绝产生的消息从构造上就是对的。
重试策略、测试、或界面读那个 code，永远不必解析句子。

### 8.2 code 是一个封闭集合

```
UNKNOWN_TARGET · LABEL_TAKEN · UNKNOWN_RESOURCE · CONNECTOR_NOT_INSTALLED
NO_TRANSPORT · NO_PROTOCOL
NO_CREDENTIAL · CREDENTIAL_REJECTED · FORBIDDEN · NO_ENDPOINT · PROTOCOL_MISMATCH
READ_ONLY · UNKNOWN_OPERATION
HANDLE_FOREIGN · HANDLE_NOT_FOUND
ROUTE_HOP · ROUTE_RESOURCE · ROUTE_PROTOCOL · ROUTE_CYCLE · SERVICE_ROUTE
```

**一次拒绝是一个 `HarnessError` 子类，因为宿主按 `code` 路由。** 用宿主自己的管线量过：

```
HarnessError 子类 → { isError: true, error: { message, info: { name, code } } }
普通 Error        → { isError: true, error: { message } }        ← 没有 code
```

`dsh-tools` 的 `errorInfo` 只对 `instanceof HarnessError` 保留 `{ name, code }`。一个普通 `Error`
到达模型时只有文本，而一个想按**为什么**分支的调用方，就得去解析那个句子——那正是宿主禁止的。

```ts
class ToolRefusal extends HarnessError {
  constructor(code: ToolRefusalCode, message: string) { super(message, code) }
}
```

**一个类型、一套 code 空间。** 一个连接器抛自己的类，会是第二件要接住的东西：框架在它处理拒绝的
每一处都要写两条分支。

**`PROTOCOL_MISMATCH` 是唯一一个由 transport 判定的 code，而它存在，是因为三种失败在线上长得
一样。** 一条路由说 `ssh`、而机器答的是 RDP，握手永远完不成——防火墙把包丢了也这样，钥匙错了也
这样。三种补救不同：改路由上的协议、修网络、换钥匙。`NO_TRANSPORT` 覆盖第二种、
`CREDENTIAL_REJECTED` 覆盖第三种，而这个覆盖第一种。一台能把协议错误和网络错误分开的 transport
（SSH 的 `Protocol` 协商失败、banner 不是预期的那个）抛它；分不出来的必须保持
`NO_TRANSPORT`，因为一个猜测会把人送去错的地方。

**那五个路由 code 是服务层的，只是拼法不同。** `setRoute` 与 `targets_route` 经由
`OperationFailure`（§9.2）作答，那里的名字是小写连字符；工具表面把它们重拼成大写下划线，好让模型看到
一套命名约定，而不是两套。它们不需要 code 之外的补救——`ROUTE_RESOURCE` 的意思是「这一跳在把它归档
进来的那次枚举之前就被点名了」，而消息说先去跑那次枚举。

**把它们漏掉，正是这里要补的那个洞。** `targets_route` 被写成会回答 `route-resource` 与
`route-protocol`（§9.4.1），而封闭集合里两个都没有，于是那个工具只能要么用一个集合之外的 code
拒绝、要么丢掉模型最需要的那一个事实。一次因为缺一次转换而卡住的 `route` 调用，和它本来要修的那条
路由，是同一个失败。

**两个句柄 code，分界在「不是你的」与「不是活的」。**

```
HANDLE_FOREIGN      这个 id 属于另一个会话
HANDLE_NOT_FOUND    本会话没有这个 id 的活句柄
```

`HANDLE_NOT_FOUND` 覆盖一条句柄不再活着的每一种方式——它的 TTL、一次 `targets_close`、它的会话
被销毁、它的目标被移除、它的连接器被卸载——以及一个从来没有存在过的 id。**那些刻意归成一个 code，
正如宿主对「点名的那个会话不存在」只给一个 `session/not-found`，由每一层解析 SessionId 的地方产生。**
模型在每一种情形下做的事都一样：再开一条。第二个 code 会让它去区分一些不需要不同动作的状态。

`HANDLE_FOREIGN` 单独留着，因为动作**确实**不同：一条属于另一个对话的句柄，不是这个调用方可以重开
的，而告诉它「它可能已经被关闭了」，会把它送去重试一次永远不会成功的调用。

**消息携带 code 携带不了的那一件事。** `aishell-e2b` 在同一种情形下就落在这个形状上——`no such
sandbox. It may have expired. Call aishell__sandbox_list …`——一个 code、一句带可能原因的话、
以及下一步。句柄的消息说它可能已被关闭、点名空闲窗口、并说去重新连接。

**一台 transport 的网络失败是一次拒绝，不是一个裸错误。** 一个被拒绝、被 reset 或者超时的
`dial` 抛出 `ToolRefusal('NO_TRANSPORT')`，消息里点名它够不到的那个地址、以及补救办法——target 没有
路由时是「配一条」，有路由时是「修那一跳」。留成一个普通的 `Error`，模型收到的就是
`connect ECONNREFUSED 10.0.3.7:3306`，没有任何东西告诉它缺的是一条路由；§8.2 关于 code 的论证，
针对的正是这种情形，而一个读不出「配一条路由」的模型，修不了它刚刚发现的这个跑不通的 AI Shell。

**这不扩展到 `probe`。** §5.3 把一次探测的网络失败留作 `unknown`，因为 `unknown` 是关于凭据的
陈述，而路由是关于网络的陈述——把前者折进后者，会把一个人送去换一把本来能用的钥匙。

**这个集合是封闭的**，因为一个 code 是对读它的东西的契约。在一个调用点随手造的 code，会是同一批
拒绝的第二套词汇，而当某天有人改名，匹配旧名的那些读者会悄无声息地停止匹配。

---

## 9. 连接器契约

一个 provider 实现这个，仅此而已。它以**仅类型**的方式被引入，所以 provider 对 `connectors` 没有
运行时依赖。

```ts
interface Connector<Auth = unknown> {
  /**
   * 这个连接器服务的 target 类型，当它能被配置成一种时。
   *
   * 一个不是 target 类型的连接器就没有它：一台纯 transport（`aishell-dsh-ssh`）、那台兜底的
   * transport（`aishell-dsh-direct`），以及每一个协议连接器（`aishell-dsh-mysql`）。人只能从有它的
   * 连接器配置出一个 target，而那正是 `ConnectorSummary.roles` 报告的东西。
   */
  readonly kind?: string
  /**
   * 这个连接器承接或说的协议，当它做其中一样时。
   *
   * **一个字段、两种用处，因为它就是一个问题：这东西在线上说什么？** `aishell-dsh-mysql` 说
   * `mysql`，实现 `connectStream`；`aishell-dsh-ssh` 说 `ssh`，实现 `connect`。调用方要哪一样，
   * 由它正在找什么决定——要把一条流包起来时找协议连接器，要开一条边时找 transport（§8 第 4 步）
   * ——而从不靠第二个字段。
   *
   * 它不是 `kind` 上的一条约定，因为 `kind` 已经另有一个意思：一个人配置的 target 类型（§6.1）。
   */
  readonly protocol?: string
  readonly label: LocalizedText
  readonly enrollment: readonly Enrollment[]

  parse(value: unknown, via: Enrollment['method']): ParseResult<Auth>
  describe(auth: Auth): AuthDescription
  probe?(auth: Auth): Promise<ProbeResult>
  refresh?(auth: Auth): Promise<Auth | undefined>
  /**
   * 这个 target 自己的服务在哪里监听——一条 `serviceRoute` 的最后一跳所需要的那个目的地
   * （§6.3.1，§8 的 `run` 第 3 步）。
   *
   * 只出现在服务位于一个依赖凭据的地址上的连接器上：一个 Kubernetes API server，它的地址由 kubeconfig
   * 持有。在一个服务是它对之签名的固定公网端点的连接器上缺席——一个云 API 从不被 dial——而那个缺席，
   * 正是让这样一个 target 上的 `serviceRoute` 在被写下时可被拒绝的东西。
   */
  serviceAddress?(auth: Auth): Promise<Endpoint>

  readonly targetOps?: readonly OpSpec[]
  /**
   * 作用在这个 target 自己服务上的一个操作。
   *
   * 当 `serviceRoute` 非空时 `upstream` 在场（§6.1，§8 第 3 步）：它就是到达那个服务的流，而连接器
   * 在它上面说自己的协议。缺席意味着自己去 dial 那个服务——常见情形，也是云连接器唯一会见到的那种。
   *
   * **收到 `upstream` 的连接器绝不能去 dial 服务自己的地址。** 那个地址正是这条流已经通向的地方。
   */
  run?(auth: Auth, op: string, args: unknown, context: RunContext, upstream?: Duplex): Promise<unknown> | BackgroundHooks
  /**
   * 到达一个资源，从本机、或从上一跳的流里面。
   *
   * `ref` 是这条边进入的东西；`next` 是字节要去的地方——这条跳后面那个资源，无论它是下一跳还是
   * 正在被到达的那一个（§6.3.1）。**当这条边后面没有跳时 `next` 缺席**，那就是零跳路由的情形：
   * 对 `ref` 本身开一条通道，不转发任何东西。`upstream` 缺席意味着从本机 dial；存在意味着在它里面
   * 开一条通道。一个接不了上游流的 transport，会把每一条路由都封顶在一跳。
   */
  connect?(auth: Auth, ref: ResourceRef, next?: ResourceRef, upstream?: Duplex): Promise<ConnectorChannel<Auth>>
  /**
   * `connect` 能开的那些资源 kind，当它们不是持有它们的那个 target 的 kind 时。
   *
   * 一个 target 的 kind 说的是怎么到达它的 API，而不是它后面在监听什么。一个云账号拥有的集群要用
   * 那个云签发的 kubeconfig 进入，而同一个账号里的机器用 SSH——所以为其中一种开边的连接器，把它的名字
   * 写在这里。
   *
   * **名字是全局匹配的。** 一个资源 kind 在所有连接器之间唯一，所以这次查找只看这个列表，从不问是哪个
   * target 列的这一跳。缺席意味着这个连接器只为自己 kind 的资源开边：一个集群对它所列的 pod 做
   * port-forward。
   */
  connectFor?: readonly string[]
  /** 把一条流包进一种协议。只在协议连接器上出现。 */
  connectStream?(auth: Auth, stream: Duplex, ref: ResourceRef): Promise<ConnectorChannel<Auth>>
}
```

**必需：** `label`、`enrollment`、`parse`、`describe`。`kind` 对一个可能被人配置成 target 的连接器
必需，否则缺席。

**可选，以及每一个缺席意味着什么：**

- `kind` 缺席——这个连接器不是一种 target 类型；添加 target 的对话框里不会出现它。
- `probe` 缺席——这个 kind 无法离线检验。
- `refresh` 缺席——这份凭据从不需要续期。
- `targetOps` / `run` 缺席——这个目标没有自己的操作。
- `serviceAddress` 缺席——这个 target 的服务是一个固定的公网端点，所以它不接受 `serviceRoute`。
  声明了它，就必须在凭据里没有地址时抛 `NO_ENDPOINT`，而不是一个裸错误（§6.3.1）。
- `run` 不带 `upstream`——这个 target 上的 `serviceRoute` 兑现不了（§8，`run` 第 3 步）。
- `connect` 缺席——这个连接器不开任何边。
- `connectFor` 缺席——这个连接器只为自己 kind 的资源开边。
- `connectStream` 缺席——这个连接器不说任何协议。

**`parse` 把采集方式作为第二个参数接收。** 由框架提供，因为只有它知道：是它跑了那次采集。一个从
值的形状去反推方式的连接器，会在两种方式产出相似值的那天答错。

**`describe` 是判定哪些字段承载认证的唯一一处**，也是拼装列表 `identity` 的唯一一处。其他任何方法
都不再重新推导其中任何一个。

**一个连接器绝不能** 读取凭据存储、注册自己的工具、知晓另一个连接器、或把框架能借以说话的东西
交给它。

### 9.1 Enrollment

```ts
type Enrollment =
  | { method: 'oauth'; issuer: string; clientId: string; scopes: readonly string[]; flow: 'loopback' | 'device' }
  | { method: 'form'; schema: unknown }
  | { method: 'discover'; scan: () => Promise<readonly DiscoveredAuth[]> }
  | { method: 'issued'; issue: (auth: unknown, request: IssueRequest) => Promise<unknown> }
  | { method: 'none' }

/** 凭据是为哪个资源签发的。 */
interface IssueRequest {
  readonly target: string
  readonly resource: ResourceRef
}
```

**是 `method` 而不是 `kind`。** `kind` 意味着一个人配置的 target 类型（§9）；一个 enrollment 的
判别标签是值如何被收集，而用同一个词去拼它，会让两件不相关的事情共用一个名字。`parse` 收到的
是它、参数名叫 `via`，而那个参数本来就叫这个。

一个连接器可以声明多于一个，由表单给出选择。一个集群既可通过导入已在机器上的 kubeconfig 配置，
也可通过粘贴一份；一个服务既接受 bearer token，也接受 basic auth。

**enrollment 是值如何被收集的方式，它不被存储。** 存储里的，是 `parse` 归一化后的东西。

**`issued` 是系统产出的值，不是一个人打进去的。** 它存在的理由是：有些资源的凭据，它能由自己的系统
按需签发——一个 CCE 集群的 kubeconfig，由云根据账号的密钥对产出。所以没有表单，也没有要问人的东西；
连接器拿到的是这个 target 自己的凭据，加上名册里那条资源记录。

**它只用于资源的凭据。** 签发方是**为那个资源**而被问的，所以 target 自己的凭据——它不点名任何资源
——仍旧走表单。一个同时声明了两者的连接器，是在告诉框架每个 scope 走哪扇门。

**两扇门最后落到同一个地方。** 值以那个 enrollment 自己的 `method` 作为 `via` 被 `parse`，然后归档
到该 scope 下；声明了多于一种方式的连接器按这个判别标签来解析，因为一对访问密钥和一份 kubeconfig 要
各自对着自己进来的那扇门做校验。下游没有任何东西会问它是从哪扇门进来的。

**`Enrollment.oauth` 在这里被声明，而目前哪里都没有实现它。** 第一个需要它的连接器，把那条流程
实现在自己里面；等第二个需要同一份代码时，把它抽成一个共享的包，是一次机械的动作，而不是任何一方
的前提。契约里没有任何东西取决于那份实现住在哪里，所以这个声明可以先于它定下来。

### 9.2 配套类型

```ts
interface TargetRecord {
  readonly label: string
  readonly kind: string
  readonly description?: string
  /**
   * 怎么到达这个 target 自己的资源，按顺序。为空或缺席意味着 AI Shell 本来就在它的网络里（§2.2）。
   *
   * 经由 `setRoute` 写入，不经由 `setTarget`，因为路由在被写下时就被检查，而元数据不（§9.3）。
   */
  readonly route?: readonly RouteHop[]
  /**
   * 怎么到达这个 target 自己的服务——它的 API——当那个服务不在 AI Shell 能 dial 的网络上时（§2.2）。
   *
   * 对多数 target 缺席或为空：一个云账号的 API 是公网的。对一个私有集群则在：它的 API server
   * 只从 VPC 里面作答，所以它上面的每一个 `run` 都必须先经这里的跳打开。
   *
   * **它是一串通往一个服务的跳，不是通往一个资源的跳**，而它的最后一跳的目的地是这个 target
   * 本身——从 target 的凭据里解析，不从名册（§6.3.1）。
   */
  readonly serviceRoute?: readonly RouteHop[]
}

/**
 * 路由的一跳：一条边，以及它进入什么。
 *
 * **`target` 正是让一台堡垒机服务多个账号的东西。** 一个通过 `terraform_apply` 部署堡垒机的
 * 智能体，把它建在某个账号里——它在那边是一台 ECS，被 `list_ecs` 枚举出来，凭据归档在那个账号
 * 的名册下。另一个账号在自己路由里点名那个账号来到达同一台机器；它不会得到同一台主机的第二份记录。
 */
interface RouteHop {
  /** 这一跳的资源所在的 target。缺席意味着通道正在打开的那个 target——常见情形。 */
  readonly target?: string
  /** 这条边进入的东西。它的 `endpoint` 是在哪 dial 的地址，而且它覆盖名册缓存的那个：第一跳从
   *  外面进入、要公网地址，它之后的从里面进入、要内网地址（§2.4）。 */
  readonly resource: ResourceRef
  /** 在 `resource` 上说什么，当名册条目没说的时候。
   *
   *  一次枚举报成 `ecs` 的堡垒机没有 protocol——云不知道它上面跑没跑 SSH——所以写路由的人补上它，
   *  而那也正是「这个资源是一条入口」那个决定（§2.4）。名册条目已经带了一个时缺席。 */
  readonly protocol?: string
}

interface ResourceRecord {
  readonly kind: string          // 'rds' | 'ecs' | 'pod'
  readonly id: string            // 它自己那套系统用的名字
  /** 让 `id` 唯一的那个作用域，当这套系统有这种东西时。Kubernetes 的 namespace 就是；§6.4 按
   *  `(kind, namespace, id)` 合并，所以两个 namespace 里各一个叫 `mysql-0` 的 pod，保持为两条
   *  记录。对名字在 target 内唯一的 kind 缺席。 */
  readonly namespace?: string
  /** 没有任何东西声明它时缺席：一次 `ecs` 枚举说出存在什么机器，而不说它上面谁在说话（§2.4），
   *  所以由一条路由跳补上。 */
  readonly protocol?: string
  /** 一次枚举学到的、关于怎么 dial 它的东西，当那套系统会报出它、且它不变时。一条路由跳的
   *  `endpoint` 覆盖它，而 pod 的地址在连接时解析，从不缓存到这里（§2.4）。 */
  readonly endpoint?: Endpoint
}

interface TargetSummary extends TargetRecord {
  /** 本会话对该目标的权限（§4）。 */
  readonly writable: boolean
  /**
   * 是否有已挂载的连接器服务于 `kind`。
   *
   * `false` 会让其余每一个运行时字段从构造上就是陈旧的：没有任何东西能探测一个无连接器服务的
   * kind，也没有任何东西能跑一个它没有声明的操作。页面靠这个字段分辨「连不上」与「连接器未安装」，
   * 而两者修法不同。
   */
  readonly served: boolean
  readonly credential: CredentialState
  /** 当状态是 `verified`、`rejected`，或 `unverified` 且有探测记录时在场——从没跑过探测时缺席。§5.3。 */
  readonly probe?: ProbeResult
  /** 这个目标到达过的、或被要求到达的资源。§6.3。 */
  readonly resources: readonly ResourceRecord[]
  /** 要穿过哪些资源才能到达它里面的任何东西，按顺序。§2.2。它随 target 一起到达调用方，因为调用方
   *  必须在打开一条通道之前就知道它会不会需要一台堡垒机——而且是完整的形式，因为一跳可能属于
   *  另一个 target，并且带着它自己的 protocol 与 endpoint。 */
  readonly route: readonly RouteHop[]
  /** 怎么到达这个 target 自己的服务。为空意味着这台主机能直接 dial 它。它随 target 一起到达调用方，
   *  因为它改变的是 `run` 做的事，而不只是 `openChannel` 做的事（§2.2）。 */
  readonly serviceRoute: readonly RouteHop[]
  /**
   * 一个已安装的连接器可以用它把通道包起来的协议 kind。
   *
   * 是名字，不是操作：这里的 `mysql` 意思是「有连接器会说它」，不是「这个端口说的是它」。通道
   * 根本不可能存在时为空。
   */
  readonly protocols: readonly string[]
  /**
   * 该 kind 的完整目录——不是本会话可执行的子集。
   *
   * 能不能执行是闸的答案（§8），而一份过滤过的清单会让模型以为某个操作不存在。`served` 为 false
   * 时为空，或者该 kind 没有声明 `targetOps` 时为空。
   */
  readonly ops: readonly OpSpec[]
}

interface Handle {
  readonly id: HandleId
  readonly target: string
  readonly resource: ResourceRef
  readonly credential?: string    // 资源的那条记录；缺席时是 target 的
  readonly expiresAt: number
  readonly ops: readonly OpSpec[]
  /** 链上最后一个连接器：`exec` 跑在它上面，而一次句柄关闭最后调它的 `close()`。它下面的那些
   *  通道——某一跳的，或者协议在同一个流上的——是框架自己的，按开的顺序记着、逆序释放
   *  （§6.2、§16.1）。 */
  readonly channel: ConnectorChannel<unknown>
}

interface Connection {
  readonly handle: Handle
  readonly ops: readonly OpSpec[]
  /** 一个已安装的连接器可以用它包起来的协议 kind。 */
  readonly protocols: readonly string[]
}

type CredentialScope =
  | { readonly target: string }
  /** `namespace` 出现在记录带着它的同一个位置，理由也一样：两个叫 `mysql-0` 的 pod 是两份
   *  凭据（§6.4）。 */
  | { readonly target: string; readonly resource: string; readonly namespace?: string }

type SessionKey = string
type HandleId = string

/** 一个连接器能担任什么。由它实现的方法推导而来。 */
interface ConnectorSummary {
  /** 注册它的那个包——连接器的身份，因为一台纯 transport 或协议连接器没有 `kind` 可被命名。 */
  readonly id: string
  /** 它服务的 target kind，当它能被配置成一种时。纯 transport、纯协议连接器与兜底者缺席。 */
  readonly kind?: string
  readonly protocol?: string
  readonly label: LocalizedText
  readonly enrollment: readonly Enrollment[]
  /**
   * 这个连接器持有的角色，推导而来而非另行声明。
   *
   * `target`——它声明了 `kind` 与 `targetOps`/`run`，所以人可以配置一个。
   * `transport`——它声明了 `connect`，所以能开一条边。
   * `protocol`——它声明了 `connectStream`，所以能在一条通道上说话。
   *
   * **一个连接器可以持有不止一个**，而 `target`+`transport` 这一对是常见情形：一个集群既是可配置
   * 的东西，也是到达某个 pod 的路。只有 `protocol` 是另一种常见形状，而这正是本字段存在的原因：
   * 配置页不能把「MySQL」列进那个添加 target 的对话框里，因为协议连接器没有自己的操作，而那样一个
   * kind 的 target 永远不会工作。
   *
   * 从连接器实现了什么推导，而不是在它旁边另行声明：一个声明了「protocol」、随后又实现了 `connect`
   * 的连接器，会是同一个问题上的两个答案。
   */
  readonly roles: readonly ('target' | 'transport' | 'protocol')[]
}

/** 一个连接器在环境中发现的候选，尚未被人选中。 */
interface DiscoveredAuth {
  /** 显示在选择器中，如 kubeconfig 的 context 名。 */
  readonly label: string
  /** 原样交给 `parse`；框架不解释它。 */
  readonly raw: unknown
}

/** 校验一条 enrollment 产出物的结果。 */
type ParseResult<Auth> =
  | { readonly ok: true; readonly auth: Auth }
  | { readonly ok: false; readonly error: string }

/** 一份已存凭据以何种方式认证，由 `describe` 算出、从不存储。 */
interface AuthDescription {
  /** 稳定标识：`ak_sk`、`sts`、`token`、`client-certificate`…… */
  readonly method: string
  /** 人在列表里读到的东西，如「访问密钥」。 */
  readonly label: LocalizedText
  /**
   * 列表与名册在名字下面显示的那一行——`AK ****9f2a`。
   *
   * 在这里拼装，因为只有连接器知道哪些字段能辨识这份凭据、哪些本身已经是秘密。
   * **它绝不能携带任何足以让人用上这份凭据的值**，因为它以明文存在索引里（§13）。
   */
  readonly identity: CredentialIdentity
}

/**
 * 一个 `background: true` 的操作借以写入的那个任务。
 *
 * 宿主的 `JobHandle`，窄化到连接器能对它做的事。身份与生命周期属于注册表：连接器不能结束它、
 * 不能读它，也永远看不到另一个调用方的游标。它写，模型和 Session 面板读——不同的读者、不同的
 * 游标、一个环。
 */
interface JobWriter {
  append(text: string, options?: { readonly channel?: 'stdout' | 'stderr' | 'log' }): void
  updateProgress(line: string): void
}

/** 一次写注册表的结果。 */
type OperationOutcome<T> = ConnectionRpcResult<T>

/**
 * 本服务放在失败上的那些 `code`。
 *
 * 稳定的名字，而不是一段消息：表单为每个 code 给出一种补救，而按 `message` 匹配会在某天措辞被改
 * 的时候失效。`message` 携带细节。
 */
type OperationFailure =
  /** 没有目标用这个 label；它可能在另一个窗口里被移除了。 */
  | 'unknown-target'
  /** 另一个目标已经用了这个 label。 */
  | 'label-taken'
  /** 需要一份凭据而没有，或者连接器拒绝了某条路径产出的那份。 */
  | 'invalid-credential'
  /** 一条 enrollment 路径跑了却没有产出凭据：人取消了、提供方拒绝了请求、拿不到它的元数据、
   * 或者环境读不了。哪一种是 `message` 说的。 */
  | 'enrollment-failed'
  /** 存储写不进去。 */
  | 'write-failed'
  /** 一条路由跳点名了一个不存在的 target。 */
  | 'route-hop'
  /** 一条路由跳点名了一个那个 target 的名册里没有的资源。 */
  | 'route-resource'
  /** 一条路由跳没有 protocol：它自己的没有，它名册条目上的也没有。 */
  | 'route-protocol'
  /** 一条路由穿过了它为它而写的那个 target。 */
  | 'route-cycle'
  /** 这个 target 不能有的一个 `serviceRoute`：它的连接器没声明 `serviceAddress`，或者
   *  `run` 接不了 `upstream`，所以那条链走不通也走不完——或者这个 target 同时还有一条非空的
   *  `route`，而没有任何 `connect` 能表达那种情形（§6.3.1）。 */
  | 'service-route'
```

**`OperationOutcome<T>` 就是宿主的 `ConnectionRpcResult<T>`**，所以服务、RPC handler 与页面
用同一种拼法写一个结果，中间没有任何翻译。`OperationFailure` 是本服务在它 `ok: false` 那一支里
产出的、封闭的 code 集合。

**`CredentialScope` 的资源那一支点名的是资源，不是它的协议。** 协议在名册上（§6.3），所以框架从
那里读它，而不是相信一个调用方去复述它——与它不是 `connect` 参数是同一个理由。一个名册里没有的
资源没有协议可供收集凭据，而那次调用回答 `UNKNOWN_RESOURCE`。

**`CredentialState` 是推导出来的，从不存储。** 存储说它持有什么；最近一次探测说那管不管用。一个
存下来的枚举得和两者保持同步，而那个过期的情形——令牌已被吊销，记录还写着 `verified`——会一直
读起来像个能用的目标，直到一次调用失败。

**`resources` 在 `TargetSummary` 和索引里**，因为凭据存储无法枚举：「这个 target 有哪些资源」
这个问题，只从凭据那边是答不出来的。

**`identity` 到达模型是刻意的。** `AK ****9f2a` 是连接器已经判定为可以示人的那一行（§5.2），而它与
label 在同一条消息里——一个只被告知「有凭据」却不知道是哪一份的模型，得去问一个列表本可以回答的
问题。永远到不了它那里的，是连接器没有放进去的任何东西。

**账号自己的名字是第二个事实，来自第二个地方。** 凭据可能自带它（kubeconfig 里有 context 名、
数据库用户就是它自己），也可能不带：一把 AK/SK 只说明自己是哪把钥匙，而它背后是哪个 IAM 用户，
只有去问 IAM 才知道。所以 `describe` 只拼 `id`，而 probe——它本来就要连到系统上问这把凭据还能不能
用——顺便报告答案里带的名字。**名字搭在 probe 的结果上，而不是单独一个字段**，所以下一次 probe 的
答案把它整体替换：一把被拒的凭据会忘掉它曾经代表的那个账号，不需要第二个字段去同步。

**`Handle.ops` 被复制到句柄上**，好让 `exec` 能鉴权，而不在调用时伸手去够连接器的对象。这是框架
为了回答 `targets_connect` 本就做过的那一次读取；把答案留着，不是第二次读取。

### 9.3 服务

```ts
interface ConnectorsService {
  registerConnector(connector: Connector): () => void
  listConnectors(): ConnectorSummary[]
  listTargets(): TargetSummary[]

  target(label: string): TargetRecord | undefined

  /**
   * **一次写入回答的是一个回声，不是一份状态。** 下面每一个 `ok: true` 的值是一条记录的方法——
   * `setTarget`、`setRoute`、`setCredential`——返回的都是**这次调用**写下或观察到的东西。没有
   * 任何一个承诺那个值在一刻之后仍然是最新的：一个事实有两个写入者是平常的，写入是最后写赢，而
   * 那个事实对应的事件（`target.changed`、`mode.changed`）才是把两个写入者带到同一个答案的东西
   * （§11.2）。
   *
   * **这就是为什么没有任何读者从回复里画一个活着的界面。** 一行从它自己的回复重画，会在另一个
   * 窗口取代它之后仍然显示自己的写入，而两个窗口会一直分歧到其中一个被重新加载。界面从事件重画，
   * 而事件不携带值——它说的是**某个东西变了**，页面重读 `targets_list`（§11.1）。
   */

  /**
   * 写下一个目标的记录——它的 label、kind 与说明。
   *
   * label 是新的就创建，不是就替换那条记录。只管元数据：凭据走 `setCredential`，
   * 所以一个改说明的调用，不会因为省略了凭据而把认证抹掉。
   *
   * **已存在的 label 是被替换，不是被拒绝。** 改说明是对一条已存在记录的写入，而一个分不清
   * 两者的调用方得先读一遍，并且和每一个其他写入者竞争。`create` 要的是另一种行为：带上它时，
   * 一个已被另一个目标占用的 label 回答 `label-taken` 而不是被覆盖——那正是一个读过列表、确认
   * 名字空着、并把它当作事实来源去创建在上面的调用方所要的。
   */
  setTarget(record: TargetRecord, options?: { readonly create?: boolean }): Promise<OperationOutcome<TargetRecord>>

  /**
   * 写下到这个 target 的通道或操作要穿过哪些路由。
   *
   * **和这个接口里其他每一个方法不同，它受 `writable` 制约**——理由见下面那条关于「一条路由不是
   * 元数据」的说明。
   *
   * **两个会话同时写一个 target 的路由是最后写赢**，而 `target.changed` 带
   * `change: 'routed'` 是把两个窗口带到同一个答案的东西（§11.2）。回复回显的是这次调用写下的
   * 东西；窗口从事件重画，按上面那条通则。
   *
   * **在这里检查，而不是在 `openChannel` 时**，因为一条路由能有的每一种失败，在它被写下的那一刻
   * 都由注册表可判：一跳的 target 不存在、一跳的资源不在那个 target 的名册里、以及一条绕回自己
   * 起点的跳链。其中任何一种留到 `openChannel` 时才发现，意味着一个人配置了某个不可能工作的
   * 东西，然后在之后一次不点名任何跳的调用上才发现。
   *
   * `route-hop`、`route-resource`、`route-protocol`、`route-cycle` 与 `service-route` 说明是
   * 哪一种（§9.2）。
   *
   * **循环检查沿 `RouteHop.target` 走。** 一条路由可以点名另一个 target 的资源——一台堡垒机服务
   * 多个账号正是如此——所以检查走的是 target，不是资源名，并拒绝一条到达它自己起点的链。
   *
   * **它也拒绝一个到处都没有 protocol 的跳。** 只有当有东西说出它上面谁在说话时，一跳才可用：
   * 它自己的 `RouteHop.protocol`，或者名册条目的。`list_ecs` 刻意不报 protocol（§9.6），所以一个
   * 把 ECS 放进路由的人必须在这里写 `ssh`；等 `openChannel` 才发现这个遗漏，正是这道检查存在的
   * 意义所要避免的那种迟到的失败。它是 `route-protocol`。
   *
   * **而且它把那个 protocol 归档到名册条目上。** 这是除 `run` 第 4 步之外唯一一处写名册的地方，
   * 遵循同一条规则（§6.4）：说出「怎么到达一个资源」的那次调用，同时把「怎么到达它」归档下来。
   * 没有它，一跳永远没法收集它自己的凭据——资源凭据表单靠把名册条目的 `protocol` 与一个协议连接器
   * 匹配来找到字段（§12.2），而一台 ECS 在这次调用给出它之前没有任何 protocol。一台 protocol 只活在
   * 跳上的堡垒机，会是一个谁都给不上钥匙的资源，而 §8 第 5 步恰恰要在走这条路由之前拿到那把钥匙。
   *
   * **归档之后，两者就是一个值。** `RouteHop.protocol` 是补上缺口的那份输入；这次调用之后名册带着
   * 它，而后面某一跳若省略了这个字段，继承的是名册里的答案，而不是把名册清空。所以这个字段在跳上
   * 始终是可选的，也从不会变成第二份会漂移的副本——一条不带它重写的路由，不会擦掉名册学到的东西。
   *
   * **`serviceRoute` 拿到同样的检查，外加它自己的两条。** 它的跳和 `route` 的跳被完全一样地检查；
   * 此外这个 target 的连接器必须既接受 `run` 的一个 `upstream`（§6.1），又声明 `serviceAddress`
   * （§9），因为它们是同一条流的两个端：一个产出到那个服务的 socket，另一个消费它。一个云连接器
   * 两者都不声明，所以一个云账号上的 `serviceRoute` 回答 `service-route`——它的 API 是公网的，
   * 经隧道到它是一跳什么都换不来（§2.2）。
   *
   * **它还拒绝一个两者都有的 target。** `serviceRoute` 与 `route` 是对一个 target 的两个问题的
   * 回答，而一个既需要到达它服务的方式、又需要到达它资源的方式的 target，等于说它的资源又在别的东西
   * 后面——一条 `connect` 表达不了的链（§6.3.1）。同一个 code，`service-route`。
   */
  setRoute(
    target: string,
    route: readonly RouteHop[],
    serviceRoute?: readonly RouteHop[],
  ): Promise<OperationOutcome<TargetRecord>>

  /**
   * 移除一个目标、归档在它下面的一切、以及所有指向它的句柄。
   *
   * 它的各个资源的凭据先走，一个键一个，因为存储没有前缀删除（§16.3）。每个会话对它的
   * `writable` 条目被丢弃。
   */
  removeTarget(label: string): Promise<void>

  setCredential(scope: CredentialScope, via: Enrollment['method'], value: unknown)
    : Promise<OperationOutcome<{ target: TargetRecord; probe?: ProbeResult; resource?: ResourceRecord }>>
  /**
   * 立即探测一个目标，并把结果记下来供列表显示。
   *
   * 当这个 kind 没有 `probe` 时（§5.3），`value` 是 `undefined`：方法跑了，而没有东西可以拿来测，
   * 那不是一次失败。宿主画的是同一条线——`FsService.processPathFromHostPath` 对「这个执行世界读不了
   * 那个宿主文件」返回 `undefined`，而不是抛错。
   *
   * `invalid-credential` 才是失败：有探测，而没有凭据可供它检验。
   */
  probeTarget(label: string): Promise<OperationOutcome<ProbeResult | undefined>>

  /**
   * 加一条名册条目，而不必有任何东西连接过它。
   *
   * 调用方给 `kind`、`id` 与 `protocol`——一个输入他本就拥有的数据库的人，三个都知道，而别的什么
   * 都给不出它们。当一个资源只会作为点名了 protocol 的一跳被到达时，`protocol` 可以省略，而一个
   * 想拿某台 ECS 当堡垒机的人正是这种情形：它自己的 protocol 在跳上（§9.2），因为同一台机器可能
   * 对一条路由说 SSH，而对另一条什么也不说。
   *
   * `endpoint` 是可选的：对一个由它的 transport 按名字解析的 kind，它不必要；对一个 transport
   * 解析不了的，人也未必知道，而第一次 `openChannel` 会说出来。
   *
   * 它从不携带 `identity`：那一行来自 `describe`，而 `describe` 需要一份已存的凭据，所以它会在
   * 凭据被写入时出现在条目上（§13）。
   */
  addResource(target: string, resource: ResourceRecord): ResourceRecord
  removeResource(target: string, id: string): Promise<void>

  /**
   * 跑一条连接器的发现路径，并报告它找到了什么。
   *
   * 是 outcome，不是一个裸数组：「这里没有候选」与「这次扫描跑不起来」是两个不同的事实，而一个裸的
   * `[]` 会把两者都渲染成一个空选择器——一个 kubeconfig 读不出来的人，会被告知他没有。
   *
   * `enrollment-failed` 说明是哪一种。一个空的 `ok` 列表意味着扫描跑了、什么也没找到，而那是一个
   * 真实的答案。
   */
  discover(kind: string): Promise<OperationOutcome<readonly DiscoveredAuth[]>>
  authorize(kind: string): Promise<OperationOutcome<{ value: unknown }>>

  /** 本会话对某个目标的权限。会话从调用中读取。 */
  writable(target: string): boolean

  /**
   * 设置它、记录它、宣告它，并返回这次改动是否被接受。
   *
   * 上面那条通则适用：这个布尔值说的是写入落地了，而那一对的新位置以 `aishell/mode-changed`
   * （§11.2）到达。两个会话同时翻动同一对是平常的，且最后写赢——这张 map 每对只有一个值，而事件
   * 是让两个窗口到达同一个答案的东西。
   */
  setWritable(target: string, writable: boolean): boolean
  listWorkingSet(): TargetSummary[]
  selectTarget(target: string): void

  runTarget(target: string, op: string, args: unknown): Promise<unknown>
  openChannel(target: string, resource: ResourceRef): Promise<Connection>
  runOnChannel(handle: string, op: string, args: unknown): Promise<unknown>
  /**
   * 关闭一条通道，并报告它因此停掉了什么。
   *
   * `closed` 是它此前是否开着；`stopped` 按 `jobId` 点名这次关闭结束的那些后台任务（§10）。
   * 一个关掉自己正跑着一份 `terraform apply` 的句柄的调用方，取消掉了那份 apply，而一个布尔值
   * 会让它以为工作还在继续。
   *
   * **`closed: false` 覆盖三种情形且不区分它们**：这个 id 从来没有活过、它已经被关闭了、或者它属于
   * 另一个会话。一次关闭是幂等的、可以盲调，这正是它作答而不是拒绝的原因——唯一需要分辨的是
   * `exec`，而它有两个 code（`HANDLE_NOT_FOUND` 与 `HANDLE_FOREIGN`，§8.2）。
   *
   * **一个在途的前台操作是被等待的，不是被取消的。** TTL 从不从一个运行中的操作手里拿走句柄
   * （§16.1），而一次关闭是同一规则从另一侧看：这次关闭在操作落定之后才解析，无论它是作答了还是
   * 抛出了。只有 `background: true` 的操作会被停下，因为它有一条调用方要的取消路径；一次前台调用
   * 没有那样的路径，杀掉它会让某人正等着的工作失败。
   *
   * **一次关闭释放这条句柄的开启所获得的每一条通道，逆序**（§6.2）：最后一个连接器的、然后协议
   * 的、然后每一跳的，一直到第一条。从下往上关，会把一个 socket 从一条还跑在它上面的通道脚底下
   * 抽走。
   */
  closeChannel(handle: string): Promise<{ closed: boolean; stopped: readonly string[] }>
}
```

**配置不是会话级的；执行是。** `setTarget`、`setCredential`、`removeTarget`、`addResource`、
`removeResource`、`probeTarget`、`discover`、`authorize` 作用于 AI Shell——谁能添加一个账号，是
关于**人**的问题。只有 `writable`、`setWritable`、`listWorkingSet`、`selectTarget` 与那四个执行器
读调用的会话。

**`setRoute` 在这条线的配置一侧，不在执行一侧。** 一条路由本身触达不到任何东西：真正沿着它发送
字节的那个操作，每一次运行都单独过闸。拿 `writable` 去管路由，等于拿目标的权限去质问 AI Shell，
而暴露这件事的场景很普通——只读会话可以连接，于是它可能需要修它用来连接的那条路由，而 `writable`
恰好会拒绝这个修复。

路由确实决定着一份已存凭据下一次被送往哪里，所以**工具**在调用它之前问人（§4.2）。服务本身仍然
只是一个写入者：一个人从配置页面做同样的更改，不会被一条描述另一种动作的权限拒绝。

**没有任何方法把会话作为参数。** 它从调用的上下文中读出。

**活着的句柄是一张以 id 为键的 map，而一条关闭的句柄会离开它。** 一次关闭之后什么都不留：没有墓碑、
没有「哪个会话曾持有它」的记录。这正是让 `HANDLE_NOT_FOUND` 成为一个答案的原因（§8.2）——这张 map
分不出「一分钟前关掉的」和「从来没有铸造过的」，而调用方在两种情形下做的事相同。

**另一种做法——留一个标记好把两者分开——被考虑过，并依据宿主自己的先例否决了。**
`dsh-agent` 里的 `AgentHandle` 明确**不是一个可查找的对象**（"the handle is exposed only to the
consumer owner that created it"），而宿主对一个已消失的、被点名之物的唯一错误是一个 code，
`session/not-found`，文档写着 "produced by every layer that resolves a SessionId"。在这里加第二个
code，就是本框架发明一个宿主并不做的区分。

这张 map 也是 TTL 清扫所遍历的东西（§16.1），所以只有一处活句柄的存储，而不是两处可能互相分歧的。

**一个已销毁会话的状态由框架释放，不是由一次调用。** 宿主宣告 `session/disposed`，`connectors`
丢掉属于那个会话的一切——句柄、权限条目。没有 `closeAll`：一个关闭所有句柄的方法，要么
需要一个会话参数而承诺与行为相反，要么关掉还在跑的会话。

**这次释放等那个会话启动过的东西落定，而它就是 §16.1 的规则用在了一个事件上，而不是一次调用上。**
一个会话可能在它里面的某次 `targets_run` 还在跑的时候被销毁；先关它的句柄，会让那次操作以一个关于
管道的错误失败。所以处理器让工作落定，然后才丢状态——和一次关闭、一次目标移除、一次卸载，走的是
同一个序列。

### 9.4 工具

```
aishell__targets_list()                     每个目标，带权限、路由与资源
aishell__targets_run(target, op, args)      在目标本身上执行一个操作
aishell__targets_connect(target, resource)  打开一条到某个资源的通道
aishell__targets_exec(handle, op, args)     在通道上执行一个操作
aishell__targets_close(handle)              关闭通道
aishell__targets_route(target, routes)      说明 AI Shell 怎么到达这个 target
aishell__targets_config(target, config)    写这个 target 所属 kind 自己的设置
aishell__targets_add(target, kind, …)       配置一个新的 target
aishell__targets_remove(target)             移除一个 target 以及它名下登记的东西
aishell__target_probe(target)               测试凭据并记录结论
aishell__target_credential(target, …)       收集目标自身的凭据
aishell__resource_credential(target, resource, …)  收集某个资源的凭据
```

**这张表是固定的。** `targets_add` 与 `targets_remove` 在这里，是因为一个被要求部署
东西的智能体，必须能登记它被部署进去的那个账号，并在工作被放弃时撤回它；一张没有它们的表，把这
件事留给了一个智能体够不着的界面。

**工具按它作用于什么分开，而两种动作的授权方式不同。**

| 工具 | 作用于 | 由什么授权 |
|---|---|---|
| `targets_run`、`targets_exec` | 云资源、集群 | `writable`；没有它的写被拒绝（§4.1） |
| `targets_connect`、`targets_list`、`targets_close`、`target_probe` | 什么都不改 | 什么都不查 |
| `targets_add`、`targets_remove`、`targets_route`、`targets_config` | AI Shell | 人，每次调用确认一次（§4.2） |
| `target_credential`、`resource_credential` | AI Shell 已存的凭据 | 人填的那张表单 |

**`writable` 只管第一行，其他一行都不管。** 配置类工具是问人，而那个答案只授权那一次调用：它不
是权限，不会留下来，也无法不再次询问就重复使用。所以一个被授予某个账号写权限的会话，并不因此被
许可去登记或删除另一个账号——它也不需要被许可：登记一个账号在凭据到位、并且人允许写入它之前，
触达不到任何东西。

**凭据工具从不在表单之外再问一遍。** 凭据是给环境归档的，不是授予某个会话（§5.1），而一个问两遍
的表单，等于请人确认他自己刚给出的答案。

**`target_probe` 就是人按下的那个 Refresh**（§16.2 说了 probe 运行的两个时机：写入之后一次，以及 Refresh）。
没有它，一个在网络故障时得到 `unknown` 的凭据会一直停在 unknown，直到有人去换一把本来没问题的钥匙。

**一个空的答案是状态，不是失败。** `targets_list()` 在一个什么都没配置的 AI Shell 上返回 `[]`，而那
意味着「还没有配置任何目标」——模型应当说出来并指向配置页，而不是重试。它没有错误码，因为什么都
没出错：一个还没搭起来的 AI Shell 是一个正常的开始，而报告它的那条工具，正是模型最先会调的那一条。

外加两个遵循宿主表单协议的工具：

```
aishell__target_credential(target)                 账号的访问凭据
aishell__resource_credential(target, resource)     某一个资源的凭据
```

**凭据工具从不接收那个值。** 一个返回凭据的工具会把凭据放进对话记录里，所以工具请求把表单放到
屏幕上，人来填写，模型再调用一次。那个往返就是协议。

**资源那一支点名一个 `ResourceRef`，和 `targets_connect` 拿的是同一个形状。** 堡垒机的凭据是资源
凭据（§5.1），而堡垒机经由一条路由到达、不靠一个调用方已知的名字——所以那一支必须能点名任何
`connect` 能点名的资源，而不只是模型自己敲进去的那一个。

**它答的是状态，不是秘密**——与 `targets_list` 放在行上的字段相同（§9.2），所以模型两条路径读到的
是同一种形状：

```ts
// aishell__target_credential(target)
{ credential: CredentialState, probe?: ProbeResult }
// aishell__resource_credential(target, resource)
{ credential: CredentialState, identity?: CredentialIdentity }
```

只有一个 `submitted` 是没用的：人可能输了连接器的 `parse` 拒绝的东西，而一个读到「已提交」的模型
会永远重试下去。`credential: 'rejected'` 说清发生了什么，而模型下一步——再问一次，还是告诉人——
从它那里跟出来。

**资源那张表单不答探测。** 一个协议连接器没有自己的连通性（§6.1）；这份凭据管不管用，是在一条
通道打开时才决定的。

**表单经由 settings 文档到达浏览器，而 `aishell-credentials` 已经把它实现了。** 工具跑在宿主上、
表单是浏览器代码；它们之间的 fetch 通道只有浏览器→宿主一个方向，所以请求搭在一个浏览器会订阅的
易失 settings 字段（`configForms`）上。它只携带一个请求 token 和一个会话 id——**从不携带凭据、也
从不携带判定**。人提交之后，浏览器 POST 到凭据路由，而**是那条路由**验证并写存储。所以「提交」这个
动作才是把凭据存下来的那一步，不是工具：一次成功的提交已经在这里留下了一份可用的凭据，而工具下一次
作答时读存储、说出它是什么状态。

**这套机制还带来三条规则，它们在本设计所依赖的那份代码里已经定下来了（§15.1）：**

| 规则 | 为什么 |
|---|---|
| **一个进程一个请求。** *同一个*会话里的第二个调用加入已经在等的那一个。 | 一个对话里两个因凭据阻塞的调用，等的是同一个人填同一张表单；一个取而代之的第二个请求会把它以 `cancelled` 结掉，并告诉那个模型「人拒绝了」——而人从来没有。 |
| ***另一个*会话里的第二个调用被拒绝，而不是排队。** | 那份文档只放一个请求，所以写第二个会抹掉第一个——那个对话里的表单会消失，而没人回答过它。排队也帮不上忙：第二个调用会等一个正在看别处的人。 |
| **没有超时。** 请求由一个确定的事件释放：轮次被停掉，或者表单被回答。 | 一个人去控制台取一把钥匙，合理地能花十分钟，而不存在一个不是瞎猜的诚实期限。 |

**是 token 而不是布尔值，才让重开的表单真的重开。** 浏览器把每个请求的 token 和它上次处理过的那个
比较，所以表单已经开着时的第二次失败、或者取消之后的一次新调用，都会显示一张新表单，而不是被当成
已经关掉的那一张。

**工具无法等人。** 一次工具调用没有办法为一个人暂停，所以这个模式是：拒绝点名缺什么，表单出现，
模型再调一次——**那个往返就是协议本身**，而这也是为什么消息和表单被写成了一对。

**这一对，就是这两个工具存在的全部理由**，也是每一条 `NO_CREDENTIAL` 消息都要点名它们的原因。一条
说「去目标设置里加」的拒绝，递给模型的是一个它无法执行的句子：设置页是模型没有的一个表面，所以它
唯一的动作是转述这句话、然后等。点名那个工具，把同一条拒绝变成一次调用，而人最终填的是同一张表单
——从对话里填，而不是导航到某一行去填。**一条点名了模型调用不了的补救的消息，正是 §8.1 要防的那个
「没有下一步的拒绝」，只是高了一层。**

**工具表是固定的。** 一个随目标数量增长的工具表，会在每次配置变更时改变模型的请求前缀。

`targets_run` 与 `targets_exec` 的区别在于活在哪里发生，从不在于它会不会阻塞。两者都可能拿
`{ kind: 'background', jobId }` 作答。

### 9.4.1 `targets_route`

```
aishell__targets_route(target, { route?, serviceRoute? })
  → TargetRecord
```

**它存在，是因为智能体能在一个 AI Shell 还没配任何入口时，自己把那条入口造出来。** `terraform_apply`
创建一台 ECS，`list_ecs` 把它报出来、归档进名册——然后没有任何东西能说「那台机器是一条入口」。
其余的工具够得着一个资源，却说不出怎么到达它。§2.4 把这个决定称作本设计里唯一的判断，而一个刚把
那台机器部署出来的智能体，做这个判断时手里的信息比任何在配置时凭想象的人都要好。

```
agent   targets_connect('hw-prod', { kind: 'rds', id: 'rds-prod' })
        → NO_TRANSPORT：从这里够不到 10.0.3.7:3306，而这个 target 没有路由。
          如果它在一个私有网络里，给它配一条。
agent   targets_run('hw-prod', 'terraform_apply', { … 一台堡垒机 … })
        → { kind: 'background', jobId } —— 机器还不存在
agent   用宿主自己的 job_output 收取它，直到落定（§10）
agent   targets_run('hw-prod', 'list_ecs')     → bastion-1，此刻已在名册里
agent   targets_route('hw-prod', { route: [ { resource: { kind: 'ecs',
          name: 'bastion-1' }, protocol: 'ssh' } ] })
agent   targets_connect(…)
        → NO_CREDENTIAL（某一跳）：`bastion-1` 没有 SSH 密钥
agent   aishell__resource_credential('hw-prod', { kind: 'ecs', id: 'bastion-1' })
        → 人填表单，凭据路由把它存下来
agent   targets_connect(…)
        → NO_CREDENTIAL（一个资源）：`rds-prod` 没有密码
agent   aishell__resource_credential('hw-prod', { kind: 'rds', id: 'rds-prod' })
agent   targets_connect(…)                     → 通了
```

**其中两次调用以一张表单收尾，而顺序不可调换**——在堡垒机有钥匙之前，这条路由走不了；而在
`targets_route` 把它的 protocol 归档进名册条目之前，堡垒机那张表单找不出来（§9.3）。上面这个序列，
正是让一个「身后没有任何配置好的入口」的资源，**由诊断出它的那一方修得好**——那也是这个工具存在的
全部理由。

**它不受 `writable` 制约，这是刻意的。** 一条路由本身触达不到任何东西：它说的是字节往哪走，而
真正发送字节的操作每一次运行都单独过闸。拿 `writable` 来管它，是拿目标的权限去质问一个对 AI Shell
的更改；而把它揭出来的那个场景很普通——一个只读会话可以连接，也就可能需要修复它用来连接的那条路由，
而那种情况下它根本连不上。

路由真正决定的是：下一次连接时，一份已存的凭据被送往哪里；并且它会比写下它的那个会话活得更久。
所以工具每次调用都问人，而卡片本身带着那些跳——每一个资源、每一个协议，以及某一跳覆盖的每一个
地址。那个 `endpoint` 覆盖才是选择一条边拨向哪里的东西，所以卡片漏掉它，说的就是另一件事了（§4.2）。

**检查在卡片之前跑。** `setRoute` 会拒绝名册里没有的资源（`route-resource`）、任何地方都没有协议的
跳（`route-protocol`）、回到起点的一条链（`route-cycle`），以及同时要求两种路由的目标
（`service-route`）。工具先带着 `dryRun` 调一次，所以人永远不会被要求批准一个马上要被拒的更改——
而 `dryRun` 答出来的那条记录，正是卡片读取它那些跳的来源。

**模型会撞上两条拒绝，而两条都说清了该做什么**：`route-resource` 意味着这一跳是在那次本会把它登记
进去的枚举之前被点名的，修法是先跑枚举；`route-protocol` 意味着没有人说这一跳上跑的是什么，修法是
在跳上把它写出来。

### 9.5 `aishell-dsh-oidc`

**负责：** OIDC 发现、带 PKCE 的授权码流程、loopback 重定向、设备授权、ID Token 校验、登出。

**绝不能：** 持有云凭据、做任何权限判定、或被任何东西强依赖。

```ts
interface OidcService {
  identity(): Identity | undefined
  login(): Promise<Identity>
  logout(): Promise<void>
  authorize(target: OAuthTarget): Promise<unknown>
}

interface Identity {
  readonly subject: string
  readonly email?: string
  readonly groups: readonly string[]
  readonly expiresAt: number
}
```

**这是使用 AI Shell 的那个人的身份，它与任何 target 都没有关系。** 到达 `hw-prod` 靠的是 target 的
凭据——一对 AK/SK 或一份 kubeconfig——而无论有没有人登录，它都照常工作。一个没装这个插件的 AI Shell
不丢失任何 target、任何操作、任何通道；它只丢失审计记录上的 `actor`。

这个分离，正是本包是连接器框架所依赖的那个叶子、而不是反过来依赖的原因。一个想让自己的
`enrollment` 有 OAuth 的连接器用的是 `authorize`，不是这个服务的登录，因此它在一个没人登录过的
AI Shell 里照样能用。

**身份恰好用于两件事**：审计记录上的 `actor`，以及（如果 AI Shell 需要）一个人能看到哪些目标。它从不
授予云权限。

**它还没有被建造出来，而这是当前的状态，不是这份设计里的一个缺口。** 所以今天 AI Shell 写下的都是
匿名审计记录（§15.1）。下面的契约是这个插件将要实现的东西；框架今天做的事没有一件依赖它，这正是
它可以更晚到来、而不改动别处任何东西的原因。

**`actor` 是在写那条记录的那一刻读的，不是在活开始的时候捕获的。** 一个后台操作在它开始几分钟之后
才落定，而人可能在这中间登出了；那时 `identity()` 回答 `undefined`，于是那条记录没有 `actor` 发出去。
那是诚实的答案——捏造的归属比诚实的空白更糟——而且它是唯一不需要框架去决定「登出是否该抹掉谁要求了
这份工作」的答案。

`authorize` 接收的字段与 `Enrollment.oauth` 声明的一致，因为它**就是**那个声明的执行。它解析为连接器
的 `parse` 随后校验的那份凭据；流程本身对提供方返回什么没有意见。

### 9.6 两个 provider，作为例子

不是规定——是两个真实连接器采取的形状，因为本文其余部分点名了它们的操作，否则会留下未定义。

**`aishell-dsh-huaweicloud`**——一个 target kind，而 transport 只覆盖「云自己肯签发一条路」的那些：

**一对 AK/SK 签的是 HTTPS 请求；它打不开一条 TCP 连接。** 所以账号里的机器和数据库都要**经堡垒机**
的路由到达，而这个连接器不为它们声明 transport。它能开的是账号自己拥有的那个集群，因为云肯拿这对密钥
换那个集群的 kubeconfig——所以它声明 `connect` 与 `connectFor`，点名 `huaweicloud-cce` 与 `huaweicloud-cce-pod`。
一个 Kubernetes target 里的 pod 仍然是 `pod`，所以两者永远不会争同一个名字。

**它的 `run` 不收 `upstream`，而那是关于这个连接器的说法，不是框架的限制。** 账号的 API 是一个公网
端点，所以没有 `serviceRoute` 可走、也没有流可交，它也不声明 `serviceAddress`；`setRoute` 在这个
target 上拒绝一条（`service-route`，§9.3）。一个 API **并非**公网的云会是一个收那两者、并声明
`serviceAddress` 的不同连接器，而这个设计里别的什么都不变。

| 操作 | `runsOn` | `readOnly` | 返回 |
|---|---|---|---|
| `list_rds` | target | 是 | `ResourceRecord[]`，`protocol: 'mysql'` |
| `list_ecs` | target | 是 | `ResourceRecord[]`，**没有** `protocol`——一台 ECS 是一台机器，账号的 API 不知道它上面谁在说话（§2.4） |
| `list_zones` | target | 是 | 某个地域的价格与可用性 |
| `terraform_plan` | target | **是** | `background: true`；plan 文本。plan 不改变任何资源，只在这里写它的工作目录 |
| `terraform_import` | target | **是** | `background: true`；导入日志。认领写的是 state——「存在什么」的记录——而不改变任何资源 |
| `terraform_apply` | target | 否 | `background: true`；`{ kind: 'background', jobId }` |

**三个 terraform 操作按 `readOnly` 唯一回答的那个问题分开**（§8）：这个操作是否让每一个被管理的
系统保持原样。`plan` 算出一次 apply 会做什么，`import` 记录一个已经存在的资源，两者都不创建、不
修改、不销毁任何东西——所以两者都在只读会话里跑，而正是这一点让模型能在索取那份应用它的写权限
之前，先把 plan 给人看。只有 `apply` 改变资源。

**`terraform_import` 要求配置里先有那个资源块。** terraform 会拒绝一个配置没有声明的地址，而那条
拒绝带着这个指示到达模型——所以顺序是：写 `.tf`、导入已存在的资源、然后 plan。一个 terraform
已经在管理的地址会因为相反的理由被拒绝，而那正是阻止第二次调用认领出第二份副本的答案。

`region` 是每个操作的参数，绝不是凭据里的字段：账号是账号级的，而地域是一次请求去的地方。

**两个列举恰好只在一个字段上不同，而那个差别就是要点。** `list_rds` 知道它列的是一个数据库，所以它
说 `mysql`；`list_ecs` 知道它列的是一台机器，所以它什么也不说。一个数据库被直接连接；一台机器只有在
一个人说它是入口、并在跳上给出 protocol 之后，才成为一跳（§2.4、§9.2）。一个为每台 ECS 猜 `ssh`
的连接器多数时候对，并且会静默地把一台 Windows 机器接进一条 SSH 路由。

**`aishell-dsh-kubernetes`**——一个 target kind，同时也是一个 transport：

| 操作 | `runsOn` | `readOnly` |
|---|---|---|
| `list_pods` | target | 是 |
| `get` | target | 是 |
| `logs` | target | 是 |
| `apply` | target | 否 |
| `delete` | target | 否 |
| `exec` | channel | 否 |

**它是一台 transport，因为它能对某个 pod 开一条流。** `connect(auth, ref, next?, upstream?)` 打开
一条到 **`ref`** 所指 pod 名字与 `ref.endpoint.port` 的 port-forward——`next` 缺席，因为 port-forward
没有「然后去哪」——返回一个 `ConnectorChannel`，它的 `stream` 是那条双工通道，它的 `ops` 是容器
自己的（`exec`）。

**这个形状让一个集群成为一台 transport，但不让它成为一台中继。** 一条 SSH 边把字节继续送到 `next`
点名的目的地；port-forward 做不到，因为 Kubernetes API 没有「然后去哪」这个参数。所以一个集群只能
**结束**一条路由，绝不能坐在一条路由中间。穿过一个 pod 到达别的东西，需要在它里面跑一个转发进程，
而那是在通道上 `exec`——一个操作，不是一条边（§6.1）。一个把集群列进另一个 target 路由的设计，会
是在主张一跳该协议做不到的事。

**它也是私有集群 `serviceRoute` 的终点，而那正是 `run` 收一个 `upstream` 的全部理由。** 一个 API
server 只能从 VPC 里面到达的集群，被配置成 `serviceRoute: [bastion-1]`；框架走那一跳，而最后那条
流——一条已经到达 `10.0.1.5:6443` 的 socket——成为 `run` 的 `upstream`。每一个 target 操作都在那条
流上说自己的 HTTPS，而不是从本机 dial kubeconfig 里的 `server`。kubeconfig 仍然**写着**那个 server
是什么，因为 TLS 需要那个名字做 SNI 与证书校验；它已经不再是任何东西去 dial 的地址了。

**`serviceAddress` 是最后一跳用来知道该指向哪里的东西。** 这个连接器靠解析它拿到的那份 kubeconfig
来回答——host 与 port 直接从 `cluster.server` 来——所以那个地址只存在于一个地方：凭据。框架自己不
从 kubeconfig 里读任何东西，也不存任何东西（§9）。

**一台堡垒机后面的集群是量出来的，不是假设的。** 客户端库的两处接缝都接受一条已经打开的流，而且都
不需要伸进这个包的内部：

- **REST**——生成的客户端调用 `fetch(url, { agent })`，而 kubeconfig 在认证的过程中会设它自己的
  agent。一个 `promiseMiddleware` 在**那之后**跑，所以它可以把 agent 换成一个 `createConnection()`
  从中返回、从 `upstream` 取得的 socket 的 agent。
- **port-forward 与 exec**——`PortForward(config, disconnectOnErr, handler)` 与
  `Exec(config, wsInterface)` 都接受一个结构上就是 `{ connect(path, textHandler, binaryHandler) }`
  的 handler。一个那种形状的普通对象就够了；它在从 `upstream` 取得的 socket 上打开 WebSocket。

对一个 `@kubernetes/client-node`、配上一台 TLS 服务器、而服务器躲在客户端从不直接 dial 的一条 TCP
转发器后面来量：`listNamespacedPod` 返回了那个 pod，`portForward` 送达了它的负载，`exec` 送达了容器
的 `root`。所以 `k8s` 在路由机制里不需要任何特例——它既是一种 target kind，也是一台 transport，而
两个角色都经一条 `upstream` 到达。

**K8s 的这两个子资源是两件不同的东西，都返回一条流，而只有一个是跳。** `portForward` 把字节送到
一个*端口*；对端说什么，是协议连接器的事。`exec` 跑一个*进程*并返回它的管道；对端没有协议，所以
`exec` 是这个连接器的一个操作，在通道上提供，从不属于任何路由。

`list_pods` 是模型在连接之前学到 pod 名字的方式。

**一个协议连接器**，例如 `aishell-dsh-mysql`，只声明 `connectStream`、`enrollment`、`parse` 与
`describe`。它从不作为某个 target 的 `kind` 出现，也从不出现在一条路由里——它是最后一步，在一台
路由送来的流上说话。

---

## 10. 长时间操作

一个声明 `background: true` 的操作，不拿它的结果作答。它拿一个任务作答，而结果经由宿主的任务
注册表到达——宿主的 `bash`、`terminal_send`、`workflow` 用的同一套。

```
targets_run(target, op, args)   对 background: true
  → { kind: 'background', jobId }
```

**框架起这个任务；连接器只往里写。**

```
1. authorize(…)
2. 读取凭据
3. 若 `serviceRoute` 非空，走一遍它并留住它的通道（§8，`run` 第 3 步）
4. jobs.start({
     kind: 'aishell-target',
     label: `${target} ${op}`,
     owner: session,
     toolCall: { callId, rootCallId },
     run(job) { → connector.run(auth, op, args, job, upstream) → 返回 { cancel, done } },
   })
5. 返回 { kind: 'background', jobId }
6. done 落定时：逆序关闭第 3 步的通道（§6.2），然后记录 op.finished
```

**一个后台操作的 `serviceRoute` 开出来的通道活得比调用久，所以由那个任务持有它们。** 它们不能在
`targets_run` 返回时关闭——那时候活还没开始——也不能在它被收取时关闭，因为 `job_output` 可能被调
很多次。它们在任务落定时释放一次，用的是和前台调用一样的逆序。

**`op.finished` 挪到落定时。** 对前台操作两者是同一瞬间；这里隔了几分钟，而一条在调用返回时就记下
`ran` 的链路，会在 terraform 还没读完 plan 时就宣称 `apply` 成功了。

**会话在任务启动时被捕获，不在它落定时才去读。** 落定回调跑在注册表的栈上，所以调用上下文不在
那里可供读取。

**连接器不拥有任务的生命周期。** `jobs.start` 返回它自己的钩子；由注册表决定何时调 `cancel`。
一个自己去够 `ctx.jobs` 的连接器，会以自己的方式把属主围栏、保留策略与完成通知各弄错一遍。

**连接器写的是文本。** `JobOutcome.result` 是字符串，所以后台操作的最终产出不经过 `OpSpec.output`
校验。那份 schema 描述的是*工具*的规范值——那个信封。

**本框架起的任务，由宿主自己的工具去收，量过：**

```
targets_run  → { kind: 'background', jobId: 'aishell-target-…' }
job_output   → "planning...\n[status: running, 1/3]"
落定之后      → "apply complete\ndone\n[status: completed, exit code: 0]"
```

`job_output` 通过注册表解析 id，并按会话 id 实施属主围栏；它没有一张「哪个工具起了这个任务」的
名单。另一种做法——一套框架私有的注册表——会重复保留策略、围栏与通知，还要自己再做一个显示面。

**`jobs` 是必需的，不是可选的。** 这里其他每一个宿主服务都有一个值得拥有的降级模式；任务注册表
没有。

**`JobKindMap` 通过声明合并扩展：**

```ts
declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap { 'aishell-target': 'aishell-target' }
}
```

所有后台操作共用一个 kind。kind 点名的是*产出者*，而这里每一个后台操作都由同一条路径产出。连接器
不能自己加：它从不调用 `jobs.start`，而一个连接器一个 kind 会让任务列表变成连接器的第二份目录。

**Session 面板画这些，本框架不需要做任何界面工作。** `dsh-client-ui-jobs` 把会话能看到的每个任务
都画出来。label 携带操作的标识——`${target} ${op}`——因为那是这一行唯一显示的东西。

---

## 11. 记录与宣告

审计链路是一个**记录**：它回答「发生了什么」，在一周之后，而且无论有没有人在看，它都被写下来。

一个**事件**回答的是另一个问题：「刚刚发生了什么，谁现在在意」。Session 面板重画、一条通知发出
——每一个都需要当场知道，而每一个都可以不理它。

| | 链路 | 事件 |
|---|---|---|
| 没人听时会丢吗？ | **不会**——一次文件追加 | **会**——那就是它的本意 |
| 审计插件没挂载时可用吗？ | **不** | **可以** |
| 形状 | 固定的 `AuditEvent` 契约 | 宣告者与监听者约定的任何东西 |

**链路不是从事件构建的。** Cordis 只把一个事件投递给它触发时在场的监听者；`aishell-dsh-audit` 没
挂载时一个都没有，而一条静静地不存在的链路，比一条诚实地缺席的更糟。

```ts
const audit = ctx.get('audit')          // 可选（§15）
audit?.record({ action: 'op.finished', subject: target, outcome: 'denied', actor,
                detail: { session, op, readOnly: false, result: 'refused', reason } })
ctx.emit('aishell/op-finished', { session, target, handle, op, readOnly: false, result: 'refused', reason })
```

**`?.` 不是防御性噪音——它就是这个契约。** 两次调用是分开的，而其中一次允许没有人接着。

### 11.1 四个事实

| 动作 | 字段 |
|---|---|
| `target.changed` | `target`、`kind`、`change`、`actor`——`change` 是 `added`、`removed` 或 `routed` |
| `mode.changed` | `session`、`target`、`from`、`to`、`actor` |
| `connect.changed` | `session`、`target`、`resource`、`phase`、`reason?`、`duration?` |
| `op.finished` | `session`、`target`、`handle?`、`op`、`readOnly`、`result`、`reason?`、`actor` |

**每类事实一个动作，方向放在字段里。** 加一种状态是一个字段值，不是一个新动作名——否则每加一种
状态就扩一次词表，而一个扫描链路的读者在能搜索之前就得先知道每一个名字。

**`routed` 就是那条规则的应用，不是第五个动作。** 一条路由被重写的次数，远多于一个 target 被添加
或移除的次数，而它改变那个 target 上每一个操作能做的事（§9.3）。没有给它的一个值，一条路由的两份
活副本——索引里的那份，和每个窗口画出来的那份——就没有一个能把它们对齐的事件，于是保存一份旧副本
的窗口会静默地撤销较新的那一份。

**`routed` 不携带路由。** 理由和 `mode.changed` 不携带权限一样（§9.3）：一个装载新值的事件，会是
同一个事实的第二个写入者，而一个重放较旧事件的读者会画出一条索引已经不再持有的路由。事件说的是
**某个东西变了**；窗口重读 `targets_list` 去了解变成了什么。

**一次 `UNKNOWN_OPERATION` 以调用方用的那个名字被记录。** 链路说的是被要求了什么，不是存在什么
——两者之间的差距才是有价值的事实，而一条把操作换成某个合法值的记录会把它藏起来。

**`op.finished` 点名的是操作，不是工具，而 `handle` 是可选的。** `targets_run` 也在执行操作，而
一条把它记在「通道上发生了什么」这个名字下的链路，会让每一次 `targets_run` 都没有记录。

**`result` 与 `outcome` 分开。** `result` 说这次调用做了什么——`ran`、`refused`、`failed`。
`outcome` 是整个插件集共享的审计词表，说权限往哪个方向移动；一次拒绝把它设为 `denied`。

**`connect.changed` 在关闭时带 `reason`**：`ttl`、`closed`、`session-disposed`、`target-removed`、
`connector-unmounted`。没有它，一条链路分不清一次调查是自然结束还是被打断。

**`op.finished` 对一次被关闭停下的任务带 `reason: 'channel-closed'`**——与 `killed` 不同，后者是
一个人叫停了他改变主意的工作。

**凭据的内容从不出现。** 一条携带材料的链路，会变成它存在的意义所要防止的那次泄漏。

### 11.2 事件

| 事件 | 载荷 |
|---|---|
| `aishell/target-changed` | `target`、`kind`、`change: 'added' \| 'removed' \| 'routed'` |
| `aishell/mode-changed` | `session`、`target`、`from`、`to` |
| `aishell/handle-changed` | `session`、`target`、`resource`、`phase`、`reason?`、`expiresAt?` |
| `aishell/op-finished` | `session`、`target`、`handle?`、`op`、`readOnly`、`result`、`reason?` |

同样的四个事实，同样的字段名，用宿主的惯例拼写。通过宿主的 event merge 声明：

```ts
declare module '@deepseek-ai/cordis' {
  interface Events {
    'aishell/target-changed'(patch: { target: string; kind: string; change: 'added' | 'removed' | 'routed' }): void
    'aishell/mode-changed'(patch: { session: SessionKey; target: string; from: boolean; to: boolean }): void
    'aishell/handle-changed'(patch: {
      session: SessionKey; target: string; resource: ResourceRef
      phase: 'opened' | 'closed'; reason?: string; expiresAt?: number
    }): void
    'aishell/op-finished'(patch: {
      session: SessionKey; target: string; handle?: HandleId; op: string
      readOnly: boolean; result: 'ran' | 'refused' | 'failed'; reason?: string
    }): void
  }
}
```

这次合并就是两半之间的全部接口；一个监听者重复这个块，而不是去引入框架。

**Cordis 就是总线。** 在同一个进程里再造一条总线，会重复分发、带类型的载荷与按 agent 的作用域，
并加一个没有新能力的调度器。

**不具备的是进程之间的总线。** 宿主只把自己的一份固定事件列表转发给浏览器，并且只接受**一个**
这样的事件源。所以浏览器需要自己的路径。

**每个事件都是关于一个当前状态的事实，不是一条只该执行一次的指令。** `handle-changed` 带
`opened`，说的是「现在有一条句柄开着」，不是「加一」。一个漏掉了三条、随后重读快照的订阅者会
收敛，因为快照和事件描述的是同一个事实，而晚到的那个赢。

---

## 12. 界面

两个，回答两个不同的问题。

| 界面 | 列出 | 为什么 |
|---|---|---|
| 配置页 | **每一个**已配置的目标 | 它管理注册表 |
| Session 面板 | **每一个**已配置的目标，每行带本会话的权限 | 它回答「这段对话能改什么、正在做什么」 |

**配置页可以新增环境；它仍然不能设置凭据。** 这是两个不同的问题，早先的正文把它们混为一谈。凭据表单
渲染在某个对话的输入区里，而 `main` 是 `scope: 'root'`、没有对话——但**创建一条记录是对注册表的写入**，
`target/set` 接受它而不需要 session。所以页面标题旁、刷新左边有一个添加按钮，打开一个三字段表单。

**那三个字段就是 `TargetRecord` 的标识字段**——名称、连接器、描述——也正是 `targets_add` 的参数，
所以人和模型添加同一个环境时填的是同样三件事。路由需要一个可跳转的目标，凭据需要环境先存在，所以
两者都是后续步骤而不是这里的字段。

**连接器选择器只列出持有 `target` 角色的类型。** Host 从连接器实现的方法推导 `roles`（§9.2），而列出
一个纯 `protocol` 连接器（mysql、ssh、tcp）会造出一行永远 `served: false` 的记录——起因是人在这个
列表里善意的一次选择，而他无从诊断。判据用 `kind !== undefined` 在今天的所有连接器上碰巧一致，但从
第一个为其它组合声明字段的连接器起就不再一致，所以线上类型现在带上了 `roles`。

**重名被拒绝，不被覆盖。** 表单发 `create: true`，于是 Host 回答 `LABEL_TAKEN`；替换那条记录会在
不出声的情况下删掉挂在那个名字下的路由和凭据。表单把这个拒绝显示在它自己的字段旁。

**人在编辑自己的注册表，本身就是权威。** 一个 root 作用域、代表注册表拥有者行事的页面，所以这次
写入不需要 session，也不弹对话框——那张卡片是给**模型**请求的更改用的（§4.2），而人在自己的设置页上
按一个按钮不是那种更改。

**配置页是一个设置页，不是卡片墙。** 它列的是同类物，不是指标，所以它跟随 shell 自己的设置行既定的
形状：一条阅读栏、一叠整宽的行、行与行之间一条细线，每行一条名字行加一条支撑行。四张带边框的卡片，
会让眼睛在读到四个名字之前先要分辨出四条边。

**连接器用自己给自己的名字显示，而不是包名。** 每个连接器都声明一个 `LocalizedText`
（`{ en: 'Huawei Cloud', zh: '华为云' }`），这样界面可以说出人装的是什么，而不是 `huaweicloud#2`
——那是包标识，它的重要性在于「装了两个同类连接器」时用来区分，所以它是脚注而不是标题。语言的选择不是
网页该做的决定：`ctx.locale.resolveText` 走当前的 fallback 链，所以中文读者看到「华为云」，而没有 `zh`
的语言回落 `en`——和插件市场给索引词条用的同一条规则。

**root 作用域的 slot 无法被注入。** `GlobalStandardProps` 是空的，而 locale 座位只带 `t` 不带语言 id，
所以一个 `main` 条目既拿不到 `inject` 面，也够不到 `ctx.locale`。因此这页经由一个组件工厂注册，闭包捕获
`resolveText`；闭包每次注册建一次、随注册销毁，因此没有任何东西变成模块全局。那个解析函数每次调用都读
实时快照，而 `slots.installLocale` 在 `locale/change` 时重渲染，所以语言切换能到达连接器名字，不需要
这个包自己订阅。

**连接器列表是一个两行的网格。** 一行一个连接器会让每一行长度都不同——`Huawei Cloud kind huaweicloud`
对 `tcp protocol tcp`——于是眼睛没有可以顺着往下走的东西。一个名字压在它的事实上，让每个条目高度一致，
而 `auto-fill` 的 `15rem` 在页面 44rem 的阅读栏里排两列：这是人不用转头也能比较的最多数量。实测：五个
连接器、三行、每个条目 36.2px。

**一个 root 作用域的页面同样有字典。** `main` 拿不到会话绑定（§12），但这不等于它没有文案：页面注册
自己的 locale 命名空间、slot 声明它，和面板完全一样；侧边栏自己的入口标签也由 `t` 生成——`ui-sidebar`
在 `locale/change` 时重新同步它的行，所以来自字典的标签会跟随人的选择，不需要重新注册。

**页面自己预留顶部空间。** `main` 面板位于 shell 的标题条下方，`AppFrame` 为此发布了
`--dsh-frame-top-clearance`。一个从 `0` 开始的页面，在 macOS 上会把标题放到交通灯按钮底下——第一版
实测就是如此。

**页面不能点名一个样式表里不存在的 token。** 第一版用 `--dsw-alias-border-neutral` 画卡片边框，而
这个名字在 `design-platform.css` 和 `base.css` 里都没有；解析不到东西的 `var()` 不画任何边框，于是
卡片轮廓静默消失了。页面用到的每个名字都是已发布样式表定义过的。

**只有面板带开关，而且是一行一个。** 每一行的开关显示并设置这个会话对那个目标的状态，因为这个
事实是关于**那一对**的事实（§9.3）。它通过 `writable/set` 调 `setWritable`，而行从门禁报告的
结果重绘，而不是从这个应答重绘（§12.2 最后一段）。

**没有会话级开关，而早先的正文指了一个已经不存在的表面。** 本节原先说开关住在输入框区域的会话
徽章上，经由 `permission-route.ts` 把**这个会话知道的每个目标**一次设定。那个徽章随旧的账号表面
一起删掉了，而没有任何别的表面调用过它的路由——所以有一段时间，面板画出一个权限，而产品里没有任何
东西能改它：`setWritable`、端点、客户端调用全都在，**唯独调用者一个都没有**。

行级开关堵上这个缺口，而它也是门禁实际具有的形状：权限是按 `(session, target)` 的，所以一行设置
一对，恰好说出了门禁强制执行的东西；而单个会话开关必须把一个按目标的事实归约成一个模式，可能宣称
得比门禁答应的更多。因此 `permission-route.ts` 现在无人引用，仅作为待删除的死代码留着——**绝不能
把它接在这一行旁边**，两个写者写同一个事实正是 §12.2 禁止的状态。

**读写的开关读起来是「当心」，不是「拒绝」。** 只读是姿态自身的默认值（§4），所以画成安全色；
读写是让 agent 能改动一个运行中系统的那个状态，所以画成警示色。方向很重要：如果按「允许」用绿色，
只读开关反而会看起来像宽松的那一个。

**只有放宽权限时才先问。** 把某个目标从只读按到读写会弹一个 `RiskConfirmation`——产品自己的确认
对话框，也就是沙箱「Full access」门用的同一个原语——只有勾选并确认之后才真的写。反方向按下则
立即写入。

不对称本身就是重点。只读由框架强制，所以离开它就是错误不再可挽回的那一刻：被删掉的资源通常
回不来，而创建出来的东西一直计费到被拆掉。反方向是放弃权限，那里放对话框没有后果可描述——而且会
把人训练成习惯性地关掉真正重要的那一个。这也是这个面板之前那个权限徽章所遵循的规则。

**对话框是浏览器侧的，不是 `userQuestions`。** 那个服务渲染在某个对话的 Agent 里，而面板上的一次
按下没有 Agent——浏览器请求只带一个 session，别的什么都没有（§12.1）。所以这道门是面板自己渲染的
客户端原语，这也正是它能出现在人刚按下的那一行上方的原因。

**在哪儿回答了，哪儿就关掉所有这道门。** 同一个 profile 的多个标签页共享同一张权限表，而
`mode-changed` 经由 mux 送达每一个（§12.1）。所以持有这个对话框的标签页，在那个目标的权限变化时
把它撤掉——不管是谁改的：另一个标签页、agent、还是一次工具调用。

没有这次撤回，卡片会一直在问「切到读写？」，而那个目标已经是读写了。`setWritable` 是幂等的，所以
没有任何值被弄坏——缺陷是**屏幕在反驳门禁**，以及一次确认写下一个已经为真的值。这正是旧版逐徽章
确认想保证的性质：一个值，一道门。

**是快照决定，不是事件。** 一道门是关于一个事实的问题，它只在目标还在、且仍是只读时成立——所以
面板**对它读到的每一份 `list`** 复核，而不是对它听到的事件复核。只看事件漏掉了两种情形：目标被从
注册表里删掉，卡片就指着一个列表里已经没有的东西；以及真值由某条没被广播的路径改变了。匹配的是
**目标，不是 session**——两个标签页是两个对话，按 session 比较永远不会撤掉另一个标签页的卡片。

**刷新不会恢复这道门。** 凭据表单在刷新后要重放，因为有一个 tool call 被它的答案阻塞着：卡片消失
会让那个调用永远挂着。权限确认没有调用者——在人为确认之前它什么都不改变，所以刷新之后没有任何
状态需要恢复。把人已经用刷新表达过「算了」的模态框重新弹出来，是在替人做决定；而且它会和上面的
撤回规则打架：从存储里恢复出来的门，可能指着一个期间已经被删掉的目标。

**两个标签页可以同时被问，这不是冲突。** 两张卡问的是同一个目标的同一个问题；谁先确认谁改变权限，
另一张在快照到达时关掉。没有第二个写者、没有需要排序的东西，因为唯一的写者就是那一条路由。

**这个表面上的每一个字都在字典里。** 面板把自己的文案注册在自己的 locale 命名空间下，slot 声明
点名那个命名空间，于是框架注入绑定好的翻译函数——而键名打错是编译错误，不是一个空白药丸。`zh` 是
键集的源头，`en` 与之镜像，和 brand、llm 两个包用的是同一种排布。

**目标的 label、kind 和凭据摘要都是数据，不是文案。** label 是人自己输入的；kind 是连接器自己的
标识符，并且以等宽字体当作标识符来画。翻译任何一个，都是在给一个已经被人命名过的东西另起名字，
而 `huaweicloud` 的第二种拼写是要永远对齐的东西。

**这一行从它自己做的那次写入重绘。** §12.2 说界面画的是门禁实际做的事，而 `mode-changed` 是让
**别的**标签页知道一个不是它做的写入——所以面板在自己这次写入一有应答时立刻重读快照，而不是让重绘
依赖那一帧到达。实测：一个已经落地的改动，在屏幕上一直不可见，直到手动刷新——那正是「帧因为
session id 不匹配被丢掉」的样子。

**面板列出每一个已配置的目标，而模型看到的是同一份列表。** `targets_list` 返回每一个目标，且每行
带着本会话的 `writable`，所以面板与模型读的是同一组事实。一行上的开关真正改变的是模型被**允许做
什么**：翻动它调用 `setWritable`，而**那个**模型读得到。列出一个目标本身不是一种权限。

**数据说清一行的全部；画什么由界面决定。** 面板画的是它那条 28px 高能装下的。一个只发那些字段
的服务，会让明天的界面去拼第二次调用，而拼接处正是两者会产生分歧的地方。

### 12.1 浏览器通道

浏览器够不着 Cordis 服务。存在两条通道，按形状选：**一条 fetch 路由**用于请求与应答，
**一条流式 fetch 路由**用于事件。

**请求与应答走一条 fetch 路由**，用
`ctx.connection.fetch.register({ path, methods: ['POST'], requestBody: 'buffered', fetch })` 注册，
用浏览器自己的 `fetch` 调用。信封是 `{ ok: true, value }` 或
`{ ok: false, error: { code, message } }`。

**为什么不是宿主的 RPC 通道。** 对照 dsh 0.2.2-rc.5 实测：浏览器那一侧的 `connection` 句柄带
`interactions`、`openWebSocket`、`isLoopback`、`generation`——**没有 `rpc`**。typert 那条路要求两端
各有一份清单，而它的生成器在本仓库跑不了（协议包必须是一个 workspace 成员；这里它是发布依赖），
手写一份清单又需要把 `zod` 打进浏览器 bundle，因为 shell 的模块表只带 `react` 和它自己的 loader。
fetch 路由这些都不需要，而且它正是本仓库已经在用的机制：`aishell-credentials` 的凭据路由就是这么
注册的。

```
POST /api/aishell/connectors    { endpoint, payload }

endpoint              payload                              → value（ok: true 时）
'list'                { session? }                         → { targets, connectors }
'busy'                { session? }                         → readonly string[]
'target/set'          { record, create? }                  → TargetRecord
'route/set'           { session, target, route, serviceRoute? } → TargetRecord
'target/remove'       { session, label }                   → null
'config/set'          { target, config }                   → TargetRecord
'credential/set'      { scope, via, value }                → { target, probe?, resource? }
'credential/ask'      { session, scope }                   → { collecting: boolean }
'probe'               { session, label }                   → ProbeResult | undefined
'resource/add'        { target, record }                   → ResourceRecord
'resource/remove'     { session, target, id, namespace?, kind? } → null
'discover'            { kind }                             → readonly DiscoveredAuth[]
'authorize'           { session, kind }                    → { value }
'writable'            { session, target }                  → boolean
'writable/set'        { session, target, writable }        → boolean
'handle/close'        { session, handle }                  → { closed, stopped }
```

**`session` 恰好在这次调用没什么可授权时是选填的。** `list` 与 `busy` 画的是注册表和一份瞬时的
占用集；没有会话时它们的每一行带 `writable: false`，那是注册表给出的答案，而不是谁的权限。
`target/set` 与 `credential/set` 同样不带会话：一个人编辑自己的注册表时，他本人就是那个主体；
而一份凭据的键点名的是一个 target，不是一个会话（§8.1）。其余每一个端点都点名一个会话，宿主会
先确认那个会话存在，才代它行动。

**`busy` 是轮询，不是订阅。** 一条 `text/event-stream` 会在它活着的整段时间里占掉浏览器每个源
连接池里的一个连接，而一页上不止一条流就会把池子抽干。哪些行正忙是瞬时的信息——值得每两秒发一个小
请求，不值得一条常驻连接。宿主多路复用的 WebSocket 上那条推送流负责发送变化；这个端点是晚打开的
面板恢复状态的方式。

**那一列是成功值，也只是成功值。** 一次拒绝是信封的 `ok: false` 那一支，带它的 code。把失败写进
这张表，会让它每一行重复一次，并让某一个端点与其余的端点对「拒绝长什么样」产生分歧。

**handler 按 `endpoint` 分派，永远返回那个信封，绝不抛异常。** 宿主会把未捕获的抛出转成一个
`internal` 失败，那会丢掉表单用来匹配的 code。

**每个端点的载荷就是服务方法的参数。** `resource/add` 携带 `{ target, record }`——它归在哪个目标
下，以及一个带 `kind`、`id`、`protocol` 的记录，加上人知道时的 endpoint——因为那正是 `addResource`
接收的东西。一个把它重塑过的载荷，会是一个要另外保持同步的第二份签名。

**`resource/remove` 点名的是键，不只是名字。** §6.4 的键是 `(kind, namespace, id)`，所以载荷可以带
`namespace` 与 `kind`；只给一个 id 会匹配第一条，框架只删那一条，绝不删一个集合。删一个名册上没有的
东西是 `UNKNOWN_RESOURCE`，而不是一次静默的成功——存储只在已存在的目标上落盘，其余的直接丢弃，所以
一个把交来的记录原样返回的方法，会在什么都没写的情况下宣称写过。

**每一条答案取决于会话的端点都点名一个；配置类的那些，在事实属于 AI Shell 整体时一个都不点名**——
`route/set` 就是后者：一条路由是一个对 AI Shell 的更改，`setRoute` 不读 `writable`（§9.3）。
**一个点了名的会话是被拒绝，而不是被信任的。** 检查用的是宿主自己的：活着的经 `ctx.sessions.get`，
持久化的经 `ctx.sessionQuery.readSession`。只有活着的不够——出厂的 `SessionStore` 只装本进程打开过的，
所以一个恢复出来的会话，在页面正画它面板的那段时间里会被拒绝。页面不得对一个不存在的会话动手：
`writable` 对它读到 `false`，看起来像一次正常的拒绝，而不是一个坏请求。

**一个被拒的写，不能从这里问人。** 只有工具表面能弹卡片；下面每个端点照旧拒绝。一个能弹出并回答
它的页面，就是在给自己授权。配置类端点是另一回事：它们不动任何权限，配置页面本来就是人的界面。

**流走宿主自己的载波，不走它自己的路由。** 一条 `text/event-stream` 路由在它打开的整个期间
占住浏览器的**每个源六条连接**之一，而且只支持单个订阅者。实测：两个标签页，各带这条流加上凭据
表单那条，就到上限了，此后每一个请求——包括人要用来作答的提交路由——永久排队。关掉一个标签页就
好了，这是连接池被占满的特征，而不是活干得慢的特征。

所以流是 `/api/remote.mux` 上的一条**Remote stream**：宿主本来就把它的每个事件放在每个标签页
**一条** WebSocket 上，按频道多路复用，而一个包通过 `ctx.typert` 注册端点就能加入
（`typertGateway.claimsEndpoint` 接受任何包注册的端点）。端到端实测：一个第三方流端点，由浏览器
经由 mux 调用，帧送达时**新增的 HTTP 连接数为零**。每个标签页一条连接，与其他所有包共享，标签页
数量没有上限。

**载波断开会让一条逻辑流永久结束，所以浏览器会重开它。** 实测于已发布的 gateway：生成的 stream 方法背后
只有 `open()` 这一个生成器，而它没有监督者——只有**物理** mux 会重连。于是一次 socket 丢失会让 `for
await` 正常结束，之后再没有人拉取。这让面板不是变空而是变错：`busy` 只从流里维护，所以一个
`busy:false` 帧没能到达的行会一直显示「操作中」。

重开带退避（400ms 起，翻倍到 8s），并在某次尝试收到过帧时重置——重启中的宿主很快回来，而已经消失
的宿主不会被逐帧轮询。**一次重开宣告一段空隙**：各个表面清掉只有流能恢复的东西并重读快照，与一个
冷启动订阅者的恢复步骤相同。

**流是会丢事件的，晚到的订阅者靠读一个状态来恢复。** 这是让这个载波变安全的规则，它约束这里的
每一条流：

- 忙碌流只承载*变化*。一个晚打开、或重连的面板，用 `list` 读它的快照，然后再继续监听——恢复步骤
  与一个冷启动的订阅者所做的是同一步，而快照与事件描述的是同一个真相。
- 凭据表单流承载的是*一个仍然开着的问题*，那是一个宿主跨页面刷新而持有的状态。它没有可读的路由，
  所以它按 §12.1 的要求做：向每个新订阅者重放它仍然活着的请求。

**这里没有任何东西返回句柄的通道。** 没有端点接受或返回流，所以 §6.2 的规则在浏览器边界上同样
成立。

#### 凭据表单流

连接器通过 `aishell/credential-request` 瀑布请求字段；这条流是那个问题到达浏览器的方式，也是
一个点了"更新凭据"的人再次看到表单的方式。

| 帧 | 含义 |
|---|---|
| `request` | `id`、`sessionId`、`title`、`schema`——一个还没人回答的问题 |
| `settled` | `id`、`sessionId`、`outcome`——在**某个**标签页里被回答过了，所以每个标签页都撤掉它画的东西 |

**过去的是 schema；值永远不过去。** 字段是一份声明，所以按构造就是公开的。答案走提交路由回来，
那条路由只为这一个问题存在。

**每个新订阅者都会收到重放，重复打开也会再发一遍。** 请求是一个状态——宿主一直持有它直到有人回答
——所以一个在它发布之后才订阅的标签页仍然必须知道它。没有重放的话，刷新了页面的人看着表单消失，
而宿主还在等一个从此只能由没人画出过的卡片来送达的答案；实测：此后每次点"更新凭据"都毫无反应。

**重复打开重发的是请求帧，而不是一条聚焦命令。** 聚焦是一个只对文档里已经存在的卡片有效的动词，
所以一条裸的"去聚焦"帧服务不了一个从未收到过请求的标签页。请求帧可以：手里有卡片的标签页把它带到
前面且已输入的值不丢，从未画过的标签页把它打开，正在显示另一个会话的标签页忽略它。一个帧，三种
状态，每种都由界面幂等地处理。

**把卡片带到前面，即使什么都没动，也要看得见。** 一张已经滚到视野内、字段也已经聚焦的卡片，会让
`scrollIntoView({ block: 'nearest' })` 和 `focus()` 双双变成空操作，于是第二次点击在屏幕上什么都不
变，读起来像是坏了。所以卡片会被打上一个标记，做一次动画扫过——`box-shadow` 上一圈尺寸与颜色同时
变化的环，这样看不出强调色与卡片底色差别的观看者也能看到，而在 `prefers-reduced-motion` 下整条
动画被去掉，此时滚动与聚焦的字段就是反馈。标记是一个跨一帧先删后设的属性，不是一个 class，这样在
第一圈还在跑时点第二下会把它重新启动，而不是被合并成一片寂静。

### 12.2 人看到什么

配置页列出每一个目标，第二行说关于它凭据的已知情况。**五种事实、五句话、五种补救：**

| 这一行的事实 | 第二行 | 人该做什么 |
|---|---|---|
| 没有凭据 | `还没有凭据` | `⋯` → 更新凭据 |
| 存了，从没探测过 | `凭据已保存 · 未检查` | 按刷新 |
| 存了，没有探测可跑 | `凭据已保存 · 不可检查` | 什么都不做；这个连接器没有探测 |
| 存了，探测没得出结论 | `⚠ 凭据未验证 · 3 分钟前检测` | 等一等，或者按刷新 |
| 存了，探测接受了它 | 连接器的摘要——`AK ****9f2a` | 什么都不做 |
| 存了，探测拒绝了它 | `⚠ 凭据被拒 · 3 分钟前检测` | `⋯` → 更新凭据 |
| 连接器未安装 | `⚠ 连接器未安装` | 装上它，或移除该 target |

**「未检查」与「未验证」是两行。** 前者根本没有探测结果；后者有一个，而它的 outcome 是
`unknown`。人是不是该等，取决于这个区别。

**「不可检查」是第三行，而它不是缺陷。** 一个没有声明 `probe` 的连接器（§5.3）——Kubernetes 连接器
就是一个，因为一份 kubeconfig 只有真连一次才算被检验过——永远不会离开 `unverified`。没有这一行，
页面会把「按刷新」永远摆在那里，而人会把它读成一个坏了按不动的按钮。这一行说的才是真的：这份凭据
在有东西连上时才算被检验过，在那之前不算。

**「未验证」从不写成「被拒」。** `unknown` 覆盖断掉的网络、一个 500、一次 TLS 失败。把其中任何
一个记成 `rejected`，都会把一个人送去控制台换一把本来能用的钥匙。

**一个目标的 `资源凭据` 菜单列出它到达过的东西**，并带 `+ 添加`，用来加一个在任何东西尝试过它
之前就已经知道的资源。两次写入仍然是它们本来就属于的两个事实：名册说存在哪些资源，而凭据存储
说用什么打开它们。

**两个对话框都读 `ConnectorSummary.roles`（§9.2），而那正是把它们分开的东西。**「添加 target」
只列出 roles 含 `target` 的连接器；一个只有 `protocol` 的连接器，例如 `aishell-dsh-mysql`，从不
出现在那里，因为那样一个 kind 的 target 既没有操作、也没有 `connect`。资源凭据表单则靠把**资源的
`protocol`** 与 roles 含 `protocol` 的连接器匹配来找到字段，所以一个 MySQL 资源拿到的是用户名加密码
的表单，而一个 Redis 资源拿到的是只要密码的那一张。它匹配的是 `protocol` 而不是资源的 `kind`，
因为 `rds` 与 `pod` 说的都是 MySQL，而这张表单属于协议。

**那一行从事件渲染，不从回复渲染。** `writable/set` 回答这次改动是否被接受；那一行的状态在
`mode-changed` 到达时改变。一个事实有两个写入者，正是那一行显示出一个闸并没有在执行的状态的
原因。

---

## 13. 存储

```
targets/index               JSON: [{ label, kind, description, identity?,
                                     resources: [{ kind, id, namespace?,
                                                   protocol?, endpoint? }] }]
target/<label>              在凭据存储里，JSON + base64        —— 可选
resource/<target>/<id>      在凭据存储里，JSON + base64        —— 可选
resource/<target>/<ns>/<id> 同上，当这个资源带着一个 namespace
```

**凭据住在 `aishell-dsh-credentials-store`。** 那个包本来就在本仓库中，而且它做的正是 §5 假定的
那件事：

```ts
interface CredentialsStore {
  get(account: string): string | undefined
  set(account: string, value: string): void
  delete(account: string): void
  has(account: string): boolean
}
```

每次调用同步、不做缓存，并且从操作系统钥匙串退到一个指纹加密的文件。在这里再写一个后端，等于对
「秘密住在哪里」给出第二个答案，而两者中较弱的那个，会是有人当真用上的那个。

**索引是凭据旁边的一个普通文件，位于 `$DSH_HOME` 下。** 它是框架自己的，原子写入——每次整份数组
替换——因为它是每次列目标都要读的一条小记录。

**索引是唯一能列出资源的地方**，这正是它携带它们的原因：凭据存储无法枚举。

**`setCredential` 写两样东西，按这个次序：先凭据，后它的 identity。** 存储写入成功后，框架调用
`describe(auth).identity`，把那个值放进索引条目。两步之间失败，留下的是「凭据已存、identity 还是旧的」
——可见，且下一次写入就修好了——而不是一个为从未存过的凭据宣称了摘要的索引。

**`identity` 是明文唯一触及凭据的地方，而它由连接器管着。** `describe(auth).identity` 是连接器已经
判定为可以示人的那一行——`AK ****9f2a`，不是密钥。所以索引持有的是一把钥匙的身份，而契约是：
identity 的任何成员都不携带足以让人用上这份凭据的值。

**读不出来的索引就是一个空索引，而一条损坏的条目不会带走其余的。** 写到一半被截断、或被人手改，
是它出错的方式。一个会抛异常的读者，会让插件一条目标都列不出来；一个因为一条坏条目就丢掉整个
数组的读者，会丢掉人在文件里看得见的目标。所以解析是宽容的，而一条不是记录的条目会被跳过并记
进日志。

这是这里唯一一个选择降级、而不是大声失败的存储。凭据存储不能这样——凭据缺席是一个事实，不是
一次损坏——任务注册表也不能。索引不同，因为它是「一个人配置了什么」的缓存，而空列表是界面本来
就画得出来的一个状态。

**没有写序要操心，因为没有一次写入跨越两份记录。** `setTarget` 与 `setRoute` 写索引；
`setCredential` 写凭据。任何一方失败，另一方原封不动。删除是先凭据、后索引：两次之间失败，留下的
是一个没有凭据的目标——可见、可修——而不是一份没人指向的凭据。

**路由住在索引里，而不是自己一个文件。** 它们是这个人配置的东西，它们在每一次 `run` 与
`openChannel` 时都被读，而且它们很小——所以第二个文件会是一个没有换来任何好处、却要跟着同步的第二
件东西。`endpoint` 也缓存在那里，因为一跳的默认地址必须挺过一次重启；跳自己的 `endpoint` 仍然胜出
（§2.4）。

---

## 14. 扩展

两种方式，都不改变框架。

### 14.1 一种新的系统类型

实现 `Connector`，声明 `inject = ['connectors']`，在挂载时调用 `registerConnector`。`connectors`
里没有任何东西改变，因为其中没有一个曾经点名某个 kind。

**检查清单：**

1. 必需成员，加上它那套系统需要的可选成员。
2. `enrollment` 列出系统**真正支持**的每一种采集方式，而不只是最容易实现的那一种。
3. `parse` 对 `via` switch 并归一化为扁平字段；`describe` 是判定其中哪些承载认证、并拼装 identity
   的唯一一处。
4. 每个操作如实声明 `readOnly`，也如实声明 `concurrent`。
5. 操作 schema 留在宿主强制的子集内，且用 author-facing DSL 的形式。
6. `targetOps` 按 kind 声明，绝不从某个已存账号推出。
7. `connect` 返回一个能力对象，绝不是流或地址。
8. 到达资源的连接器是 **transport**；对它说话的是 **protocol**。两者都需要，就两者都实现。
9. **如果这个连接器的服务可能是私网的，它要声明 `serviceAddress`、并且 `run` 收一个 `upstream`。**
   云 API 是公网的，两者都不需要；集群的 API 可能不是，而 `serviceRoute` 从前者解析它最后一跳的
   目的地、把最后那条流交给后者（§6.1、§9）。一个既有公网安装形态、又有私网安装形态的连接器，两者都声明。
10. 一个会跑很久的操作声明 `background: true`，而它的 `output` schema 描述那个信封。
11. 凭据以内容形式存储，**只在一次操作的时长内**交给操作。绝不以路径形式，因为一个能跑 `bash` 的
    智能体就能读路径——并且要注意这条规则的另一半，那是临时文件会弄错的：**操作读的那个文件，智能体
    也读得到**，同一个绝对路径、同一段时长。这里的 terraform 用 `spawn(env)` 取它的环境变量，是同一种
    暴露换了条路（同一 uid 下 `/proc/<self>/environ`）。诚实的规则比这一条原先写的更窄：**凭据绝不
    写到除连接器之外还有谁能读的地方**，而子进程边界是一种作用域措施，不是安全措施。需要那个更强性质
    的 AI Shell，必须把智能体的 shell 与连接器的进程隔离开；本框架做不到这一点。
12. 任何描述**请求**而不是身份的东西——地域、项目、namespace——都不进凭据。那些是操作的参数。

### 14.2 一种新的凭据获取方式

给 `Enrollment` 加一个成员，在 `connectors` 里实现一次。这是唯一会触及契约的改动，而且只触及
一处。

---

## 15. 宿主要求

```ts
export const inject = ['tools', 'connection', 'jobs']
```

| 服务 | 用来做什么 | 必需？ |
|---|---|---|
| `tools` | §9.4 列出的那些工具 | **是** |
| `sessions` | `session/disposed`，以及核对点名会话的那个 store | **否**——经 `ctx.get` 读取；没有它的宿主按给定接受 |
| `connection` | fetch 路由与事件流 | **是** |
| `jobs` | `background` 操作 | **是**——没有注册表的 AI Shell 承载不了它，而在加载时失败好过在第一次 `terraform apply` 时失败 |
| `audit` | 审计链路 | **否**——`ctx.get('audit')` 回答 `undefined` |
| `systemPrompt` | 一段向模型点名那些工具的文字 | **否**——延迟到 `ctx.inject(['systemPrompt'], …)` 之后 |
| `userQuestions` | 一次配置更改所弹出的确认卡片（§4.2） | **否**——`ctx.get('userQuestions')`；缺席时拒绝照旧 |
| `agents` | 点名一次工具调用的 Agent 的回退 | **否**——`ctx.get('agents').currentInitiator()` |

**`userQuestions` 与 `agents` 经 `ctx.get` 读取，而不是注入**，这是 `audit` 那条规则、不是
`systemPrompt` 那条：两者都是在一次调用中途被查的值，谁都不贡献那种必须被撤回的东西。

**配置卡片需要一个 Agent，而一次工具调用本来就有。** `exec.agent` 就是服务这个会话的 Agent，卡片
也画在那个会话里，所以工具直接把它交给 `ctx.userQuestions.ask`。卡片根本不需要 `agents`：它提供的是
`currentInitiator()`，用来在派发器丢了 `exec.agent` 时**点名会话**——宿主给了这两种点名调用方的方式，
而会话作用域的门禁离不开的是工具调用自己的 Agent。实测：一次真实的 `targets_list` 到达时
`exec.agent` 是空的，由 initiator 作答。

**一个必需的服务缺席，会让插件在加载时失败**，而那是得知它的地方。可选的服务经 `ctx.get(…)`
读取，由调用点处理这个缺口。

**`systemPrompt` 是那条 `ctx.get(…)` 规则的例外，而 `aishell-brand` 说明了为什么。** 对于一次调用
中途查一个值，被动读取是对的——`ctx.get('audit')` 就是。但一段 prompt 是**一份贡献**：服务走了它
必须被撤回，后来某次挂载把它带回来时它必须被加回去。`ctx.inject([...], scope => …)` 给的正是这个
生命周期，理由 `packages/aishell-brand/src/prompt.ts` 记着：这些段落是增强，一个没有 system prompt 的
AI Shell 应当失去它们，而不是挂载失败。

**同一份文件里的两个细节在这里同样适用，而且很容易搞错。** 一段的 `text` 默认会被插值，而一个不是
已知变量的 `{{` 会让组装**在 agent 步骤里抛错——那里没有任何东西接住它**——所以不带变量的散文要把
`interpolate: false` 设上。而一段的 `order` 要通过 `getSectionOrder(name)` 解析，而不是写成一个数字，
因为那些槽位是框架的。

### 15.1 本仓库内部的依赖

```
aishell-dsh-oidc   aishell-dsh-connectors          ← 两个都是可选、都还没建
                          ▲   ▲   ▲        仅类型 import
                     huaweicloud  k8s  aliyun
```

**那两个 OAuth 相关的包，本仓库里还没有，而这里没有任何东西依赖它们存在。** 上面画出的
`aishell-dsh-oidc` 是一个**形状**，不是一个包：它拥有 OIDC discovery、PKCE、device grant 与 ID
token 校验（§9.5），它是可选的，而本设计里每一部分在它缺席时都照常工作——唯一失去的是审计记录上的
那个 `actor`。

**所以今天 AI Shell 只有一种身份，而且它没有名字。** `actor` 字段从
`ctx.get('oidc')?.identity()?.subject` 读出来（§11.1），而在那个服务存在之前，这次读取回答
`undefined`。**于是现在写下的审计链路，会把每一个动作记成匿名**——那是诚实的，也正是 `undefined`
已经意味着的东西（§11.1：「一个编造的归属比一个诚实的缺口更糟」），但值得明明白白说出来，而不是让
一个读者从一条没有名字的链路里自己发现它。

**等登录到来时，契约里什么都不用改。** `Identity` 已经是链路需要的形状——`subject`、`email`、
`groups`（§9.5）——而那次 `actor` 读取是一条串起来的 `?.`，它开始作答，而不是停下。一个想提供 OAuth
的连接器会声明一个 `Enrollment.oauth`，而给它做一个单连接器的实现，可以住在那一个连接器里，直到第二个
也需要它；抽成一个共享的包，是之后一次机械的动作。

**`aishell-dsh-credentials` 是本设计的一个依赖，不是它的兄弟。** 它已经带着这个框架需要的那套凭据
表单机制——浏览器订阅的那个易失 settings 字段、那个请求 token，以及 §9.4 陈述的「一个进程一个
请求」规则。在这里重新实现它，会是「一个人怎么在不把秘密放进 transcript 的前提下把它敲进去」的
第二个答案，而两者会在其中一方改变的那天第一次分歧。

**Provider 引入的是类型，不是代码。** `import type { Connector }` 在编译期消失。

**注册是反过来的。** Provider 在运行时通过 Cordis 的服务合并触及 `ctx.connectors`；`connectors`
从不解析一个包名。

**没有任何 provider 引入另一个 provider。** 唯一会造出这种边的那个东西——一个云中立的 terraform
包——是被刻意不建造的。

---

## 16. 生命周期

### 16.1 句柄

| 时刻 | 发生什么 |
|---|---|
| 创建 | `openChannel` 返回；不探测、不刷新 |
| 使用 | 每次 `exec` 重读凭据；TTL 被延长 |
| 执行中 | **操作尚未结束时，TTL 不会到期** |
| 任务在跑 | 后台操作的句柄保持打开，直到它的任务落定 |
| 空闲 | 最后一次操作**结束**之后 **15 分钟**由 TTL 关闭 |
| 会话被销毁 | `session/disposed` 让在途的工作落定，再关闭它打开过的每个句柄 |
| 目标被移除 | 它的任务先被停掉并等待、在途操作落定，再关闭所有指向它的句柄 |
| 连接器卸载 | 先停掉并等待它的任务，再关闭那个连接器服务过的每个句柄——目标类型按 **kind**，协议连接器按 **protocol**，因为句柄的协议来自 roster 条目 |

**每一次拆除都等待在途的工作，而这是一条规则，不是四个决定。** 一条句柄有五种结束方式——它的
TTL、`targets_close`、`session/disposed`、它的目标被移除、它的连接器卸载——而每一种都在拆掉某个
操作可能正跑在上面的东西。把一个通道从一个运行中的操作底下抽走，会让那个操作**以一个关于管道的
错误失败，而不是关于它自己的活**，并往链路里写进一次没有人造成的失败。

**这条规则只陈述一次，好让那五条路不会各自漂移。** 没有任何一条拆除路径——一次调用、一个事件，还是
一个定时器——会在一个操作还跑在上面的时候就开始关通道。这些路径之间的差别，只是**哪一份**工作必须
落定：一次关闭等那个句柄上的操作，一次目标移除等那个目标上的每一个操作，一次会话销毁等那个会话
启动过的一切。等待是同一种等待。

**这里刻意没有期限，理由与 §9.3 关于 `closeChannel` 给的一样。** 对面的当事者是一个人、一张网络；
一个数字只能是猜的，而把一次 `terraform apply` 在三十秒时砍断，比让一次拆除等着更糟。等待结束于
一个确定的事件——操作落定，或者连接器的 `cancel` 返回——从不结束于一个时钟。

**一个连接器已经没了的任务无法重启**，也没有什么可以拿来重启它：跟系统说话的那段代码正是卸载掉的
东西。链路以 `failed` 和原因记录 `op.finished`，而人看到工作没有完成。那是诚实的结果——一个被后来
的挂载恢复的任务，会由一份与启动它的那份不同的连接器构建来恢复。

**十五分钟**，不是五分钟：一个在调查的人读、想、再读，而一条在思考中途死掉的句柄会让他从头再来。

**在途操作不管 TTL 都让句柄保持打开。** 一个真实网络的 `terraform apply` 要跑几十分钟，而从最后
一次*完成*的操作计时的 TTL，会把一条正在运行的隧道从底下掐断。空闲时钟从操作落定开始。

**一条句柄不是一条 socket，而 `Handle.channel` 也不是在数它们。** `channel` 是链上最后一个连接器
——`exec` 提供它的 `ops` 的那一个——它底下那些通道是框架自己的，按开的顺序记着（§6.2）。一条穿过
堡垒机的句柄持有 SSH 通道、port-forward，以及协议的会话；一条带跳链的句柄每一跳一条。所以成本是
句柄数的一个小倍数，而 TTL 仍然整体回收它——把那张栈逆序关到底。

**一次清扫，不是一个句柄一个定时器。** 框架把每个句柄的空闲截止时刻存成一个时间戳，并跑一个
单独的定时器，关闭每一个截止时刻已经过去的句柄。一个句柄一个定时器，会为通常为零的那个数量付出
一个活着的对象，而一个被创建又关闭的循环，会在清理出错时每次都泄漏一个定时器。

这个间隔相对 TTL 而言很短——十五分钟的截止配一分钟一次的清扫——因为一次清扫的代价只是读一个
map，而更长的间隔唯一换来的是句柄超出它截止时刻更久。

**并发句柄不设上限。** 约束这个数量的是 TTL。只有当真实 AI Shell 被观察到耗尽某样东西时才值得加上限，
而那时的数字来自那次观察。

### 16.2 凭据

| 时刻 | 发生什么 |
|---|---|
| 目标被创建 | 什么都不发生；`credential` 是 `absent`，不跑探测 |
| 被写入 | `parse` 校验，然后 `probe`；`verified` 或 `rejected` |
| 探测回答 `rejected` | 留着，状态 `rejected`——系统拒绝了它 |
| 探测回答 `unknown` | 留着，状态 `unverified`——什么都没被判定 |
| 连接器没有 `probe` | `unverified`，且没有探测记录 |
| 一次操作执行 | 在按目标的锁内读取，若连接器说需要则续期 |
| 一次操作发现没有凭据 | `NO_CREDENTIAL`，在任何东西到达系统之前 |
| 一次操作报告拒绝 | 状态变为 `rejected`，在结果之前宣告 |
| 探测重跑 | 按刷新时，以及一次写入之后——不按时钟 |
| 一次存储写入失败 | 什么都没变：原来那份凭据留着，答案是 `write-failed`，而那一行显示它此前显示的东西 |
| 被移除 | 先凭据文件，再索引条目 |

### 16.3 目标

| 时刻 | 发生什么 |
|---|---|
| 添加 | 写入索引条目。**不涉及任何凭据** |
| 编辑 | `description` 可改；**`label` 不可改** |
| 移除 | **它的任务先被停掉并等待、在途操作落定**，然后它的各个资源凭据（一个键一个），然后它自己的凭据，然后索引条目，然后关闭它的句柄；每个会话对它的 `writable` 条目被丢弃 |

**先停掉活，再删任何东西，而这是 unmount 用的同一条规则。** §16.1 说一个连接器的任务先被停掉并等待，
然后它的句柄才关闭，因为把一条通道从一个运行中的操作底下抽走，会往链路里写进一次没有人造成的失败。
移除一个 target 否则会让那次失败发生两遍：操作还跑着，而它下一步要重读的凭据（§5.4）已经没了。它会以
一个认证错误结束，而事后读链路的人会得出结论说凭据是错的，而不是说他移除了这个目标。

**移除一个目标，会一条一条地删掉它下面每一个资源凭据。** 存储只有 `delete(account)`，没有前缀操作
（§9.2），所以「`resource/hw-prod/` 下面的一切」这句话说不出来——框架遍历索引的 `resources` 列表，
逐个按名字删掉每个键。那份列表是准的，因为每一次枚举都会归档进去（§6.4），而那正是这件事可行的
原因。

**跳过这一步是不可恢复的。** 凭据存储无法枚举，所以一个它的目标已经被移除的键，是一个再没有东西
能找到的键：它留在钥匙串里，直到有人手工删掉它，而没有人知道它在那里。次序是先资源、再目标自己
那条记录——每一次删除都让索引比它所描述的状态稍微更不对一点，而索引是最后被移除的东西，所以中途
失败时，留下的名字仍然指着还剩下的东西。

### 16.4 一个后台操作

| 时刻 | 发生什么 |
|---|---|
| 调用返回 | 任务已注册并在跑 |
| 运行中 | 连接器追加；模型和面板用各自的游标读 |
| 会话被销毁 | 注册表取消并等待它 |
| 人叫停 | `job_kill` 到达注册表；连接器的 `cancel` 运行 |
| 落定 | 记录 `op.finished`；模型收到通知 |
| 进程重启 | 任务没了——进程状态，和句柄一样 |

### 16.5 会话的权限

只在内存中。一个恢复的会话从 AIShell 实例的 `startupPosture` 开始，自己不持有任何授权：
持久化它们会恢复一段已经结束的对话里某个人授予的写权限，而不存在任何界面来复查它们。

---

## 17. 本设计不解决的问题

- **网络隔离。** 框架不阻止智能体访问互联网。它的保证更窄：智能体没有凭据，所以它无法认证到
  这些目标所描述的系统。
- **一个被攻破的连接器。** 连接器运行在宿主进程里，如果被写成那样就能触及存储。防线是评审，不是
  一个运行时边界。
- **一个没有人配置过 API 的云。** 目标需要凭据；没有它，操作会以云自己的消息失败。
- **一个 target 里的多种资源类型。** `openChannel` 第 4 步按「持有这一跳的那个 **target** 的
  kind」解析 transport（§8），也就是把一个 target 里的每个资源都当成属于那个 target 的连接器。
  今天一个集群只有 `pod` 一种资源类型，两种读法一致。一个同时持有 `pod` 与 `service` 的 target
  ——第二种是经由负载均衡器的地址到达、而不是经 API——会让第 4 步必须去查**资源自己的** kind，
  并要求连接器声明它能够到达哪些 kind。那是一个新的声明，而在这样一种资源存在之前它什么都换不来，
  所以它被写在这里，而不是被建出来。

### 17.1 本设计中不标准的部分

- **那套工具表面。** 本框架自己的、模型与连接器之间的协议——包括 `targets_route`，它用一套别处
  没有的词汇陈述 AI Shell 的拓扑。没有外部标准覆盖它。
- **操作上的 `readOnly`。** 它是连接器的声明。框架信任并记录它；它不验证它。
- **权限模型。** `(会话, 目标)`，以 AI Shell 的姿态为默认、加上按目标的授予与撤销（§4），是本设计
  的答案。业界没有这样命名权限的：沙箱策略是按进程，云 STS 是按凭据，两者都表达不了「这个对话、这个
  账号」。
- **两种动作、两套授权。** 业界的权限模型是按进程（沙箱）、按凭据（云 STS）或按调用（审批提示）。
  没有一个把「操作这套系统」和「配置操作它的那个工具」分开，而这个分开正是让一个只读会话能跑调查、
  同时仍然由人决定这个工具指向哪里的东西（§4.1、§4.2）。
- **把一个 target 的可达性拆成 `serviceRoute` 与 `route`。** 业界惯例是一套跳的概念（SSH 的
  `ProxyJump`、`kubectl` 的每个端点一条隧道）。这里要两张表，是因为一个 target 有两个面、而它们
  可能处在不同的网络上；把两者都写出来，胜过一条去猜这个人指的是哪个的规则。
- **把一条流交给 `run`。** `kubectl --server` 加一个本机 port-forward 是到达一个私有 API server 的
  标准做法；`run` 里的 `upstream` 就是那个模式被搬进连接器，而没有任何协议标准定义它。

---

## 18. 未决问题

1. **基于组的目标可见性。** 身份携带组。一个目标是否可以声明「只有这个组能看到我」，尚未决定。
2. **审计保留。** 链路放在哪里、保留多久，属于 `aishell-dsh-audit`。
3. **本地 terraform 状态。** 已定：两种都提供，由人来选。状态的地址是一个 URI——本机上的文件用
   路径或 `file://`，共享存储用 `obs://bucket/key?region=…`——两者的区别写在部署的配置里，而不是
   藏在没人写下来的行为里。当这个部署上的每一次操作都来自同一台机器时，本地状态就够用；第二台机器
   会把它读成空的并重建一切，那是不使用存储的代价。

   **一次 refresh 会修正漂移过的状态。** `plan` 与 `apply` 都会先读系统再决定，所以一个被搬动过的
   部署留下的旧状态会被修正而不是被信任——实测：一份副本记着一个系统上已经不存在的资源，refresh
   之后读到的是「没有变化」。换状态位置仍然由人确认，因为对一个新的空位置跑第一次 plan，提议的是
   重建一切。
4. **一份智能体根本读不到的凭据。** §14.1 第 11 条诚实地说明了这种暴露：环境变量与临时文件，都是
   同一 uid 下的 shell 够得着的。AI Shell 是否应当把连接器的进程与智能体的 shell 隔开，是一个本
   框架单靠自己回答不了的运行问题。

---

## 19. 协议清单

| 位置 | 协议 | 标准 |
|---|---|---|
| 模型 → 操作参数 | JSON Schema（宿主强制的子集） | JSON Schema |
| 人 → OIDC 提供方 | OAuth 2.0 授权码 + PKCE | RFC 6749、RFC 7636 |
| 原生应用重定向 | loopback 重定向 | RFC 8252 §7.3 |
| 提供方元数据 | OIDC 发现 | RFC 8414 |
| 无浏览器登录 | 设备授权授予 | RFC 8628 |
| ID Token | JWT，对照 JWKS 校验 | OpenID Connect Core §3.1.3.7 |
| 令牌续期 | refresh token grant | RFC 6749 §6 |
| 登出 | RP-initiated logout | OpenID Connect RP-Initiated Logout 1.0 |
| SSH 隧道（若使用） | SSH 连接协议 | RFC 4254 §7 |
| SOCKS 代理（若使用） | SOCKS5 | RFC 1928 |
| Kubernetes port-forward / exec | Kubernetes API 子资源 | Kubernetes API 参考 |
| 长操作 → 模型 | 宿主任务注册表（`ctx.jobs`） | 宿主内部 |
| 浏览器 ↔ 宿主，请求/应答 | fetch 路由（一条路径，POST 信封） | 宿主内部 |
| 模型 → 人，一个问题 | 宿主的问题界面（`ctx.userQuestions`） | 宿主内部 |
| 浏览器 ↔ 宿主，事件推送 | Remote stream，走宿主的多路复用 WebSocket | 宿主内部（`/api/remote.mux`） |
| 云 API 请求 | 厂商私有签名 | **厂商私有** |
| AK/SK 录入 | 无 | **无标准；由连接器声明** |
| kubeconfig | 无 | **kubectl 约定，非标准** |
| 凭据表单 schema | schemastery，序列化 | **宿主内部** |
| Terraform 状态 | 后端配置 | terraform 约定 |

被标为无标准、厂商私有或宿主内部的那几行，正是 provider 作为独立包存在的理由。