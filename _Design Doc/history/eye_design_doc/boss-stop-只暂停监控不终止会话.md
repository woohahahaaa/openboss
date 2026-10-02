# boss stop：只暂停监控，不终止对端会话

Center 收到 boss stop 后，只在**本侧**把该会话的监控状态置为停止（暂停计时与提醒），**不再向 EYE 下发 abort / send.abort 之类的终止指令**，也就是不去真正终止对方 Agent 里的 session。

原因：Agent 调用 boss stop 之后，常常还要再补一两句话说明项目收尾与进度；如果 Center 收到指令就提前把对端 session 终止，它的话就说不完，用户反而看不到这段收尾解释。监控暂停即可，会话本身让它自然说完。
