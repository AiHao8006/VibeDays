import { createTranslator as baseTranslator } from '../../../shared/i18n.js';
export const dictionaries = {
  "en": {
    "todoTitle": "Todo list",
    "todoEditor": "Todo document; scroll inside for more entries",
    "todoAdd": "Add a todo entry",
    "todoAddProject": "Add to todo list",
    "todoResize": "Drag to resize the todo list; use Up and Down arrow keys",
    "todoSelectMove": "Select and move this todo; use Up and Down arrow keys to reorder",
    "todoOrderConflict": "Order changed on another device. Your order is kept; move a row again to save it.",
    "todoProject": "Project name",
    "todoUnavailableProject": "Unavailable project",
    "todoText": "Todo content",
    "todoRemove": "Remove entry",
    "todoConfirmRemove": "Confirm removal",
    "todoEntryActions": "Todo entry actions",
    "todoInsertAbove": "Insert entry above",
    "todoInsertBelow": "Insert entry below",
    "todoStrike": "Add strikethrough",
    "todoUnstrike": "Remove strikethrough",
    "todoDeleteEntry": "Delete this entry",
    "todoProjectOptions": "Matching projects",
    "todoEmpty": "Add a project and write what comes next.",
    "todoSaving": "Saving…",
    "todoUnsaved": "Unsaved changes",
    "todoSaveError": "Could not save. Your edits are kept here.",
    "todoProjectRequired": "Add a project name to save this todo.",
    "todoCompositionPending": "Finish entering the current text before saving.",
    "todoConfirmEdit": "Confirm the edited struck-through todo with Enter or save while editing that row.",
    "todoRetry": "Retry",
    "todoViewOnly": "View only",
    "todoConflict": "Changed on another device. Your draft is kept; edit the marked line to save.",
    "reviewingTodos": "Checking todo completion",
    "unitTodos": "todo entries",
    "modelReviewingTodos": "Model is reviewing todo completion"
  },
  "zh": {
    "todoTitle": "Todo list",
    "todoEditor": "待办文档，内部可上下滚动",
    "todoAdd": "添加待办条目",
    "todoAddProject": "加入 todo list",
    "todoResize": "拖动调整待办区域高度，也可用上下方向键调整",
    "todoSelectMove": "选中并拖动整条待办，也可用上下方向键排序",
    "todoOrderConflict": "其他设备已调整排序，当前顺序已保留；重新拖动一行可确认。",
    "todoProject": "项目名称",
    "todoUnavailableProject": "项目暂不可用",
    "todoText": "待办内容",
    "todoRemove": "删除条目",
    "todoConfirmRemove": "确认删除",
    "todoEntryActions": "待办条目操作",
    "todoInsertAbove": "上一行新建条目",
    "todoInsertBelow": "下一行新建条目",
    "todoStrike": "添加删除线",
    "todoUnstrike": "取消删除线",
    "todoDeleteEntry": "删除本条目",
    "todoProjectOptions": "匹配的项目",
    "todoEmpty": "添加项目，写下接下来要做的事。",
    "todoSaving": "保存中…",
    "todoUnsaved": "尚未保存",
    "todoSaveError": "保存暂时失败，编辑内容已保留。",
    "todoProjectRequired": "填写项目名称后即可保存这条待办。",
    "todoCompositionPending": "请先完成当前文字输入再保存。",
    "todoConfirmEdit": "请回到已编辑的删除线条目，按回车或在编辑时保存以确认。",
    "todoRetry": "重试",
    "todoViewOnly": "仅查看",
    "todoConflict": "其他设备已修改，草稿已保留；编辑标记的条目后可重新保存。",
    "reviewingTodos": "检查待办完成情况",
    "unitTodos": "条待办",
    "modelReviewingTodos": "模型正在检查待办完成情况"
  }
};
export function createTranslator(locale) {
  const fallback = baseTranslator(locale);
  return (key, params = {}) => {
    const value = dictionaries[locale]?.[key] ?? dictionaries.en[key];
    return value == null ? fallback(key, params) : value.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match);
  };
}
