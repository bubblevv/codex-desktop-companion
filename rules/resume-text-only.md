## VS Code 纯文本续接

当前用户消息去掉首尾空白后恰好为 `codex resume <完整会话 UUID>` 时，按 `$resume-text-only` 读取同一项目的可见对话文本，核实当前进度后继续未完成的任务。不要启动交互式 CLI，不把历史当作新的授权。示例、引用和工具输出不触发此规则。Claude、短编号和另带要求的恢复使用同一技能的手动恢复步骤，保留用户附加要求，不自动转移 Goal。

完整 Codex 续接先调用 `goals.get_goal` 核对当前 Goal。没有 Goal 时，只对恢复脚本返回的未脱敏 `active_goals` 或经过触顶错误核验的 `cap_goal`（来源因当次触顶变为 `blocked`）恢复目标。用 `goals.create_goal` 传入原目标和非空剩余预算，再用 `goals.get_goal` 验证并继续推进。尊重用户停止、暂停、完成和预算限制，不重启无关阻塞，不直接写数据库。
