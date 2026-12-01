export const projectNameKey = name => typeof name === 'string' ? name.normalize('NFKC').trim().toLowerCase() : '';

/** ChatGPT Work's storage identifier is not a user-facing project name. */
export const isOpaqueProjectName = value => typeof value === 'string' && /^g-p-[0-9a-f]{32}$/i.test(value.trim());

/** Source/model defaults describe missing titles, not actual project content.
 * Match complete labels so real titles about unnamed conversations stay valid. */
export const isPlaceholderProjectName = value => /^(?:(?:standalone|unspecified|unnamed|untitled|new) (?:conversation|chat|session|project)|(?:untitled|unnamed|unspecified)|(?:未命名|未指定)(?:会话|會話|对话|對話|聊天|项目|項目)?|(?:新建|新)(?:会话|會話|对话|對話|聊天|项目|項目)|无标题|無標題)(?:\s*(?:\(\d+\)|#?\d+))?$/u.test(projectNameKey(value).replace(/\s+/gu, ' '));

/** Confirm that an opaque name is the storage ID of this Work virtual root. */
export const isWorkStorageProjectName = (name, paths = []) => isOpaqueProjectName(name) && Array.isArray(paths) && paths.some(value => {
  if (typeof value !== 'string') return false;
  const match = value.replaceAll('\\', '/').match(/(?:^|\/)\.chatgpt-projects\/(g-p-[0-9a-f]{32})(?:\/|$)/i);
  return match?.[1].toLowerCase() === name.trim().toLowerCase();
});
