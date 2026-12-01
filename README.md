# 墨溪别院 · inkbrook-manor（B 版 · 内置 bridge）

把 dsh web UI 变成一座可漫游的江南水乡庄园。它是一个 **dsh web profile 插件**：装好后原生界面会多出一个「庄园」入口，点进去就是 three.js 渲染的江南别院——小桥、流水、鱼池、桃树、书斋，晨/午/暮按当前时间自动切换，并实时显示十二时辰。

![墨溪别院全景](docs/overview.jpg)

> **本分支是 B 版（`b-embedded`）**：把原本独立的 bridge 服务内嵌进插件，前端改同源 API，**装完即可完整使用**，无需另外启动 8790 端口的桥接服务。A 版（静态可玩版）仍在 `master` 分支。

## 它是干什么的

- **另一副界面**：不替换 dsh 原生主页，只在原生 UI 里加一个入口，庄园页挂在 `/manor/`。
- **新手十二课**：从「跟管家说一句话」到「建小屋、装技能、派工、看卷宗、收产出」，分庄园内与原生界面两阶段，带自动计功与进度存档。
- **庄园建造**：建造模式里放置、旋转、拆除小屋与园林构件；有名小屋对应一个 dsh Agent，拆屋同步清理名册与记忆。
- **真实对话与派工**：内置 bridge 子进程，浏览器通过同源 `/plugins/inkbrook-manor/bridge` 代理与 dsh CLI 通信，对话流为 NDJSON 实时推送。
- **技能架与卷宗架**：联网搜 GitHub 技能、取回入库、装进小屋；卷宗架可查会话、工作区、卷宗与全园公仓。
- **水乡氛围**：河岸苔石与不规则草石、带涟漪和锦鲤的鱼池、贝塞尔曲线花瓣、自动时辰与白鸽信使。

## 安装（B 版）

```bash
git clone -b b-embedded https://gitee.com/cii_960506/inkbrook-manor.git inkbrook-manor-b
dsh plugin --profile web add ./inkbrook-manor-b
```

然后启动 dsh web UI：

```bash
dsh --profile web --no-open
```

打开 `<dsh-web-origin>/manor/` 即可。

要求：dsh web profile、Node.js `^22.19.0 || >=24`。插件本身零 npm 运行时依赖，无需构建。

## 首次使用：填 API Key

B 版不再硬编码任何密钥。首次进入庄园后，在设置面板填入你自己的 DeepSeek API Key（保存在 `<DSH_HOME>/inkbrook-manor/state/key.txt`，权限 0600，绝不写入插件目录或仓库）。

- 若 dsh 进程环境里已有 `DEEPSEEK_API_KEY`，插件会**忽略它**，以界面填写的为准。
- 未填 Key 时，庄园场景、建造、十二课、时辰等仍可正常游玩；只有对话/派工会提示未配置。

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

## 许可证

MIT，见 [LICENSE](LICENSE)。场景中的苔石、苔藓与碎石模型来自 Grab3D（CC0）。
