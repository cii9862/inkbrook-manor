# 墨溪别院 · inkbrook-manor（B 版 · 内置 bridge）

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

一句话价值：装好后 dsh web 会多出一座可漫游的江南庄园，把新手引导、对话派工、技能与卷宗都收进一副 3D 界面里。

把 dsh web UI 变成一座可漫游的江南水乡庄园。它是一个 **dsh web profile 插件**：装好后原生界面会多出一个「庄园」入口，点进去就是 three.js 渲染的江南别院——小桥、流水、鱼池、桃树、书斋，晨/午/暮按当前时间自动切换，并实时显示十二时辰。

![墨溪别院全景](docs/overview.jpg)

> **本分支是 B 版（`b-embedded`）**：把原本独立的 bridge 服务内嵌进插件，前端改同源 API，**装完即可完整使用**，无需另外启动 8790 端口的桥接服务。A 版（静态可玩版）在 `master` 分支。

## 它是干什么的

- **另一副界面**：不替换 dsh 原生主页，只在原生 UI 里加一个入口，庄园页挂在 `/manor/`。
- **新手十二课**：从「跟管家说一句话」到「建小屋、装技能、派工、看卷宗、收产出」，分庄园内与原生界面两阶段，带自动计功与进度存档。
- **庄园建造**：建造模式里放置、旋转、搬迁、换肤、拆除小屋与园林构件；有名小屋对应一个 dsh Agent，拆屋同步清理名册与记忆。
- **真实对话与派工**：内置 bridge 子进程，浏览器通过同源 `/plugins/inkbrook-manor/bridge` 代理与 dsh CLI 通信，对话流为 NDJSON 实时推送；任务回执可直接打开结果与产物文件。
- **技能架与卷宗架**：联网搜 GitHub 技能、取回入库、装进小屋；卷宗架可查会话、工作区、卷宗与全园公仓。
- **水乡氛围**：河岸苔石与不规则草石、带涟漪和锦鲤的鱼池、贝塞尔曲线花瓣、自动时辰与白鸽信使；游园模式可 WASD / 点地行走、过拱桥、记位置。

## 安装

源码安装（无需 npm 包）。**B 版在 `b-embedded` 分支，务必带上 `#b-embedded`**，否则会装到 `master` 上的 A 版（无内置 bridge）：

```bash
dsh plugin --profile web add github:cii9862/inkbrook-manor#b-embedded
```

或先克隆到本地：

```bash
git clone -b b-embedded https://github.com/cii9862/inkbrook-manor.git inkbrook-manor
dsh plugin --profile web add ./inkbrook-manor
```

然后启动 dsh web UI：

```bash
dsh --profile web --no-open
```

打开 `<dsh-web-origin>/manor/` 即可。

**兼容与运行要求**：

| 项 | 要求 |
|---|---|
| dsh | web profile；已在 dsh 0.2.x 实测 |
| Node.js | `^22.19.0` 或 `>=24`（本地实测 22.23） |
| 已实测平台 | Windows 11；macOS / Linux 未实测 |
| 构建 | 零 npm 运行时依赖，无需构建 |

## 首次使用：填 API Key

B 版不硬编码任何密钥。首次进入庄园后，在设置面板填入你自己的 DeepSeek API Key（保存在 `<DSH_HOME>/inkbrook-manor/state/key.txt`，非 Windows 平台权限 0600，绝不写入插件目录或仓库）。

- 若 dsh 进程环境里已有 `DEEPSEEK_API_KEY`，插件会**忽略它**，以界面填写的为准。
- 未填 Key 时，庄园场景、建造、十二课、时辰、游园仍可正常游玩；只有对话/派工会提示未配置。

## 内置 bridge 说明

- 插件 `apply()` 时自动拉起 `lib/bridge/server.mjs` 子进程，随机端口，端口写入 `<DSH_HOME>/inkbrook-manor/state/bridge.port`。
- 浏览器不直连该端口，统一走 dsh web 同源路由 `/plugins/inkbrook-manor/bridge/api/*` 反向代理（含 NDJSON 流式与二进制透传）。
- 子进程崩溃后自动重启一次；状态落在 `DSH_HOME`，重启不丢名册与试炼进度。
- 插件卸载时自动停止子进程。
- 全程不占用 `127.0.0.1:8790`。

## 目录结构

```
cordis.patch.yml              # bundle patch：挂进 host composition
lib/index.js                  # 插件入口：/manor 静态路由、试炼 API、bridge 状态/配置/代理
lib/bridge_host.js            # bridge 子进程生命周期 + 同源反向代理
lib/bridge/server.mjs         # 内嵌 bridge（对话/技能/任务/文件系统等 API）
lib/bridge/skills_library/    # 预置技能（doc-organizer / docx / weekly-report）
assets/manor/index.html       # 庄园前端（three.js 单页）
assets/manor/assets/          # 自带 GLB 模型与 Grab3D CC0 苔石/苔藓/碎石
docs/overview.jpg             # 全景截图
```

## 权限与隐私说明

- **本机文件读写**：在 `<DSH_HOME>/inkbrook-manor/state/` 写入 Key、名册、任务、试炼进度与 agent 工作区；在插件目录之外不写任何文件。
- **子进程**：会拉起一个本机 bridge 子进程，并由它按需 spawn dsh CLI 处理对话/派工；随机端口仅绑 `127.0.0.1`。
- **外部服务**：只有你在设置面板填了 Key 之后，对话/派工才会把请求发往 DeepSeek API；技能搜索会访问 GitHub。不填 Key 时庄园功能完全离线可玩。
- **网络暴露**：`/manor` 与桥接 API 为同源匿名路由，依赖 dsh web 默认只绑本机。**不要**用 `--host 0.0.0.0` 或公网反代把庄园暴露到互联网。

## 已知限制

- 只在 Windows 11 + Node 22 实测；其他平台未验证。
- 存档按浏览器域名隔离，换域名需用「游园指南 → 导出存档 / 导入存档」手动搬家。
- 十二课后六课的「园况自动认定」部分依靠手动认领。
- 游园角色为静态 3D 模型（无骨骼），走动为整体轻晃 + 尾巴摆动的滑行表现。
- 未覆盖：真 Key 长任务、任务 cancel/retry、二进制端点、多浏览器空名册保护。

## 能力分类

界面与体验 `interface` — 布局与面板 / 交互增强；兼有新手引导与 `fun` 属性。

## 许可证

MIT，见 [LICENSE](LICENSE)。场景中的苔石、苔藓与碎石模型来自 Grab3D（CC0）。
