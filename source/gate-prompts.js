// Keep the checklist entry stable. Only the exact native Todo item is observed.
export const entry = '[GATE] 完成项目调研，进入方案设计';

export const agreement = '原生计划约定。按任务最终目的判断。新增功能、功能优化、交互改造、结构性重构或多方案技术决策，必须用原生 todo_write 在计划中单列固定条目 `' + entry + '`，内容逐字照写，不含反引号。初始状态为 pending，其余计划自由安排。纯排查、临时验证脚本、读代码确认、明确的单步修复和依赖信息检查不加。正例是把固定条目单列为 pending。反例是把它并入调研项，或第一次就标为 completed。混合任务转入改造时补加。项目调研充分、即将设计时才将此项设为 completed，可先经过 in_progress。切勿初始化为完成或与其他条目合并。标完成的那次回复仅调用一次 todo_write，不与写入或其他工具同批，等成功返回后再设计。';

export const discipline = '方案设计纪律。回到用户能验证的目标，区分明确契约、用户建议与自己的假设。假设从零设计这个功能，寻找能消除根因的不同实现原理。若备选方案有实质差异，在实施前向用户简述各自原理、代价和选择依据。现有结构合理就保留，不为比较而改造。只给结论和可核实的依据，无需展示内部推理。';
