# Codex 桌面伴侣

Windows 上的 ChatGPT 桌面端本地会话工具。竖向侧栏跟随前台会话，展示成功请求数、估算轮次、速度、缓存命中率和费用。无需启动 VS Code。

**首次运行默认启用当前用户的登录自启和所有本地项目的触顶续接。** 可在托盘菜单分别关闭。触顶续接会新建独立会话并发送恢复指令，消耗服务商额度。完全访问会话保留原权限，受限会话按只读处理。请先阅读[使用说明](desktop/README.md)。

## 从源码运行

需要 Windows x64、.NET Framework 4.8、Python 3.10+ 和 Node.js 24+。计数依赖 CC Switch 的本地代理记录，自动续接匹配 Pirten 开发者计划的明确触顶错误。

在仓库根目录执行以下命令，无需安装 npm 依赖。

~~~powershell
python -X utf8 desktop/build.py --verify
node --test desktop/test/*.test.js
~~~

构建结果位于 dist/Codex-Desktop-Companion-1.2.1/。保留完整目录，先运行“更新续接组件.cmd”，再双击 CodexCompanion.exe。更新组件前会备份已有的配套恢复文件。

## 侧栏和任务树

下图使用模拟数据。单击或右击侧栏打开菜单，点菜单外或按 Esc 可关闭。

![竖向侧栏的完整、精简和提醒状态](docs/sidebar.png)

自动续接使用独立新会话，避免复制触顶分支的全部上下文。伴侣按会话编号将多次续接并列归入主任务，可搜索、双击打开或跳到最新一轮。ChatGPT 原生列表仍会显示独立会话。

![主任务下的多轮续接](docs/tasks.png)

## 相关项目

配套的 [VS Code 触顶续接](https://github.com/bubblevv/codex-pirten-full) 和 [轮次统计](https://github.com/bubblevv/codex-rounds) 也可单独使用。本仓库已包含桌面版所需模块。
