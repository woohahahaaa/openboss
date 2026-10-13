package nodelogic

// 本文件是触发器容器（Trigger Scope）的节点类型定义，以及读取当前事件包的
// Eye Event Info 节点。触发器是画布上的容器卡片：放进容器的节点就是它的
// 工作流，容器按自身类型点火——Timer 按周期（periodSeconds），Eye Event 在
// 事件到达时。
//
// 角色信息由扫描器从下面的 @role / @triggerkind / @periodparam 注解生成，
// 前端按它识别并实例化触发器容器；引擎按角色识别触发器（base 包），不认名字。
// 界面信息（名称/简介/参数）由函数文档里的 @ui JSON 块提供——@ui 是扫描器
// 的 UI 权威；@role 等角色注解是执行/身份元数据，不进 @ui。
// 老的可放置节点 Timer / EyeEvent 已从面板删除（引擎只为旧存档保留内部名字
// 兜底）。

// TriggerEyeEvent 是「Trigger: Eye Event」触发器容器类型：EYE 事件到达时
// 点火运行容器内部的工作流（根成员）。事件数据包作为该次运行的上下文包，
// 交给容器内的 Eye Event Info 节点输出。
// @role trigger
// @triggerkind event
//
//	@ui {
//	  "name": "Trigger: Eye Event",
//	  "description": "TriggerEyeEvent 是「Trigger: Eye Event」触发器容器类型：EYE 事件到达时点火运行容器内部的工作流（根成员）。事件数据包作为该次运行的上下文包，交给容器内的 Eye Event Info 节点输出。",
//	  "layout": [
//	    [{"key":"hint","component":"h2","text":"EYE 事件到达时点火；事件数据包交给容器内的 Eye Event Info 节点"}]
//	  ]
//	}
func TriggerEyeEvent() {}

// TriggerTimer 是「Trigger: Timer」触发器容器类型：按容器自己的周期点火，
// 运行容器内部的工作流（根成员）。周期是容器卡片上的配置（periodSeconds），
// 不是节点参数；点火不给下游任何业务字段（投递即执行信号）。
// @role trigger
// @triggerkind timer
// @periodparam periodSeconds
//
//	@ui {
//	  "name": "Trigger: Timer",
//	  "description": "TriggerTimer 是「Trigger: Timer」触发器容器类型：按容器自己的周期点火，运行容器内部的工作流（根成员）。周期是容器卡片上的配置（periodSeconds），不是节点参数；点火不给下游任何业务字段（投递即执行信号）。",
//	  "params": [
//	    {"name":"periodSeconds","type":"int","hasDefault":true,"defaultText":"30","role":"config","help":"点火周期（秒）"}
//	  ],
//	  "layout": [
//	    [{"key":"periodSeconds","component":"number","label":"点火周期（秒）","min":1,"default":30,"placeholder":"到期自动运行容器内工作流"}]
//	  ]
//	}
func TriggerTimer(periodSeconds int) {}

// EyeEventInfo：输出本次事件触发运行的上下文包（事件数据包：eventType /
// sessionID / agent / host / detail 等）。只有 Eye Event 触发器容器内部的
// 这个节点能读到事件包——引擎在容器点火时把事件包作为运行上下文交给它，
// 不塞给其它成员（它们拿到的是空包，按各自语义处理）。
//
//	@ui {
//	  "name": "Eye Event Info",
//	  "description": "EyeEventInfo：输出本次事件触发运行的上下文包（事件数据包：eventType / sessionID / agent / host / detail 等）。只有 Eye Event 触发器容器内部的这个节点能读到事件包——引擎在容器点火时把事件包作为运行上下文交给它，不塞给其它成员（它们拿到的是空包，按各自语义处理）。",
//	  "layout": [
//	    [{"key":"out","component":"output","label":"事件数据包","type":"JSON"}]
//	  ]
//	}
func EyeEventInfo() map[string]any {
	return nil
}
