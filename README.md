# 墨溪别院 · inkbrook-manor

把 dsh web UI 变成一座可漫游的江南水乡庄园。它不是一个独立网站，而是一个 **dsh web profile 插件**：装好后原生界面会多出一个「庄园」入口，点进去就是一座 three.js 渲染的江南别院——小桥、流水、鱼池、桃树、书斋，晨/午/暮会按当前时间自动切换，并实时显示十二时辰。

![墨溪别院全景](docs/overview.jpg)

## 它是干什么的

- **另一副界面**：不替换 dsh 原生主页，只是在原生 UI 里加一个入口，庄园页挂在 `/manor/`。
- **新手十二课**：从「跟管家说一句话」到「建小屋、装技能、派工、看卷宗、收产出」，分庄园内与原生界面两阶段，带自动计功与进度存档。
- **庄园建造**：在建造模式里放置、旋转、拆除小屋与园林构件；有名的小屋对应一个 dsh Agent，拆屋会同步清理名册与记忆。
- **水乡氛围**：河岸苔石与不规则草石、带涟漪和锦鲤的鱼池、贝塞尔曲线花瓣、自动时辰与白鸽信使。
- **真实数据驱动**：试炼进度、会话数、技能、产出等快照由插件从 dsh 的 `DSH_HOME` 读盘聚合，不是写死的假数据。

## 安装

```bash
dsh plugin --profile web add https://gitee.com/cii_960506/inkbrook-manor
```

也可先克隆到本地再装：

```bash
git clone https://gitee.com/cii_960506/inkbrook-manor.git
dsh plugin --profile web add ./inkbrook-manor
```

要求：dsh web profile、Node.js `^22.19.0 || >=24`。插件本身零运行时依赖，无需构建。

## 使用

1. 启动 dsh web UI，左侧/顶部会出现「庄园」入口；也可直接打开 `<dsh-web-origin>/manor/`。
2. 第一次进去先看「游园指南」与「十二课」，从第一课开始走。
3. 右上角可切换晨光 / 午晌 / 暮色；不手动点时跟随当前时间自动切换，并显示十二时辰。

## 当前版本的边界（A 版）

本仓库是 **A 版（静态可玩版）**：庄园场景、建造、十二课、试炼存档都完整可用。

对话、派工、技能架、卷宗架、消息匣等能力由另一个本地桥接服务 `bridge/server.mjs`（默认 `127.0.0.1:8790`）提供，**不包含在本仓库内**。未启动该服务时，这些面板会提示 bridge 未连接，页面其余功能不受影响。

正在进行的 B 版改造会把 bridge 能力内嵌进插件、改用同源 API、Key 由用户自行填写，做到装完即完整可用。稳定后会更新本仓库。

## 目录结构

```
cordis.patch.yml          # bundle patch：挂进 host composition
lib/index.js              # 插件入口：/manor 静态路由、试炼 API、原生入口注入
assets/manor/index.html   # 庄园前端（three.js 单页）
assets/manor/assets/      # 自带 GLB 模型与 Grab3D CC0 苔石/苔藓/碎石
docs/overview.jpg         # 全景截图
```

## 许可证

MIT，见 [LICENSE](LICENSE)。场景中的苔石、苔藓与碎石模型来自 Grab3D（CC0）。
