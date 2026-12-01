// Frozen fictional coding-project notes for the public local demo.
// No production diary content or personal source identities are included.
export const fictionalProjects = Object.freeze([
  { id: 'paper-notes', name: '本地知识库 CLI', en_name: 'Local Knowledge Base CLI' },
  { id: 'morning-habits', name: 'Android 专注应用', en_name: 'Focus Timer Android App' },
  { id: 'city-walks', name: 'Rust 同步服务', en_name: 'Rust Sync Service' },
  { id: 'graph-lab', name: '图检索实验', en_name: 'Graph Retrieval Lab' },
  { id: 'pixel-studio', name: '编辑器插件', en_name: 'Editor Plugin' },
  { id: 'course-helper', name: 'CI 测试工具', en_name: 'CI Test Harness' },
  { id: 'portfolio', name: '作品集站点', en_name: 'Developer Portfolio Site' },
  { id: 'api-retry', name: 'API 重试中间件', en_name: 'API Retry Middleware' },
  { id: 'sqlite-migration', name: 'SQLite 迁移工具', en_name: 'SQLite Migration Tool' },
  { id: 'websocket-console', name: 'WebSocket 日志面板', en_name: 'WebSocket Log Console' },
  { id: 'python-packaging', name: 'Python 打包修复', en_name: 'Python Packaging Fix' },
  { id: 'cache-consistency', name: '缓存一致性排查', en_name: 'Cache Consistency Debugging' },
  { id: 'portable-paths', name: '跨平台路径适配', en_name: 'Cross-platform Paths' },
  { id: 'git-hooks', name: 'Git 钩子修复', en_name: 'Git Hook Repair' },
  { id: 'docker-cache', name: 'Docker 构建缓存', en_name: 'Docker Build Cache' },
  { id: 'type-declarations', name: '类型声明修复', en_name: 'Type Declaration Fix' },
  { id: 'utf8-files', name: 'UTF-8 读写工具', en_name: 'UTF-8 File Utility' },
  { id: 'json-schema', name: 'JSON Schema 校验', en_name: 'JSON Schema Validation' },
  { id: 'dependency-upgrade', name: '依赖升级验证', en_name: 'Dependency Upgrade Check' },
  { id: 'process-exit', name: '进程退出清理', en_name: 'Process Exit Cleanup' },
  { id: 'cli-parser', name: '命令行参数解析', en_name: 'CLI Argument Parser' },
  { id: 'http-cancel', name: 'HTTP 请求取消', en_name: 'HTTP Request Cancellation' },
  { id: 'file-watch', name: '文件监听去抖', en_name: 'File Watch Debouncing' },
  { id: 'test-clock', name: '测试时钟隔离', en_name: 'Test Clock Isolation' },
  { id: 'ci-matrix', name: 'CI 矩阵修复', en_name: 'CI Matrix Repair' },
  { id: 'benchmark-runner', name: '性能基准脚本', en_name: 'Benchmark Runner' },
  { id: 'css-cascade', name: 'CSS 层叠排查', en_name: 'CSS Cascade Debugging' },
  { id: 'sql-index', name: 'SQL 索引检查', en_name: 'SQL Index Inspection' },
  { id: 'log-redaction', name: '日志脱敏规则', en_name: 'Log Redaction Rules' },
  { id: 'archive-export', name: '压缩归档导出', en_name: 'Archive Export' },
  { id: 'error-localization', name: '错误提示本地化', en_name: 'Error Localization' },
]);

// Pair Chinese and English copy at the source so a row cannot silently lose
// one language. Work items remain short arrays for the timeline renderer.
const e = (date, brief, enBrief, work, enWork, enResult, blocker = '', enBlocker = '', next = '', enNext = '') => {
  const workItems = Array.isArray(work) ? work : work ? [work] : [];
  const enWorkItems = Array.isArray(enWork) ? enWork : enWork ? enWork.split(';').map(part => part.trim()).filter(Boolean) : [];
  return {
    date, brief, work: workItems, blockers: blocker ? [blocker] : [], next_steps: next ? [next] : [],
    en: { brief: enBrief, work: enWorkItems, results: enResult ? [enResult] : [], blockers: enBlocker ? [enBlocker] : [], next_steps: enNext ? [enNext] : [] },
  };
};

const timelines = {
  'paper-notes': [
    e('2026-08-27','先把离线知识库的边界定下来','Set the boundaries for an offline knowledge base',['将 Markdown 文件作为唯一事实来源','把索引和原文分开放置'],'Use Markdown files as the source of truth; keep the index separate from originals','The first cut can be rebuilt without touching source files','','','先试一组带链接的虚构笔记','Try a small set of fictional notes with links'),
    e('2026-08-28','CLI 骨架先跑通，再谈索引速度','Get the CLI skeleton running before tuning index speed',['补上 init、add、search 子命令','统一退出码和帮助文本'],'Add init, add, and search commands; standardize exit codes and help text','Each command reaches the same configuration loader','','','写下配置目录的解析顺序','Document configuration-directory precedence'),
    e('2026-08-30','配置路径在不同启动目录下不一致','Configuration paths vary with the launch directory',['相对路径改为相对配置文件解析','工作目录仍用于显示导入来源'],'Resolve relative paths from the config file; keep the working directory for import-source display','Running the CLI from a nested folder finds the same vault','旧测试依赖当前工作目录','An old test assumes the current working directory','补覆盖从子目录启动的用例','Add a test for launching from a subdirectory'),
    e('2026-08-31','给搜索建一个可丢弃的倒排索引','Build a disposable inverted index for search',['按词项保存文档 ID 和字符位置','原文仍在查询时读取'],'Store document IDs and character offsets per term; read original text at query time','Search returns matching snippets without duplicating note bodies','','','比较索引重建和增量更新的成本','Compare full rebuild and incremental-update costs'),
    e('2026-09-01','导入时先预览会发生什么','Preview import changes before applying them',['列出新增、内容变化和重复路径','提交前不写入目标目录'],'List new files, changed content, and duplicate paths; write nothing before confirmation','The preview exposes the affected files','','','定义重复路径的保留规则','Define how duplicate paths are handled'),
    e('2026-09-02','重复检测不能只看文件名','Duplicate detection cannot rely on filenames alone',['规范化换行后计算内容指纹','同名不同内容仍列为待确认'],'Normalize line endings before hashing; flag same-name files with different content','The importer no longer treats every same-name file as identical','空白差异是否算变化还没定','It is unclear whether whitespace-only changes count','先用标题和正文分别验证指纹','Validate title and body fingerprints separately'),
    e('2026-09-03','索引中断后要能从检查点继续','Resume indexing from a checkpoint after interruption',['记录已处理文件和索引版本','原子替换完成的索引文件'],'Record processed files and index version; replace the index atomically','An interrupted build leaves the previous index usable','','','模拟写到一半进程退出','Simulate a process exit halfway through a write'),
    e('2026-09-05','检查点恢复漏掉了最后一批文件','Checkpoint recovery misses the final batch',['把游标推进放到批次提交之后','失败时保留旧索引和检查点'],'Advance the cursor only after committing a batch; retain the old index and checkpoint on failure','A restart retries the uncommitted batch','边界批次大小尚未覆盖','The final-batch boundary is not covered','加一个刚好整除批大小的样例','Add a case whose file count exactly divides the batch size'),
    e('2026-09-06','先停一下索引重构，留住可用版本','Pause the index refactor and preserve a usable version',['保存当前格式和回滚步骤','把查询正确性列为恢复条件'],'Save the current format and rollback steps; make query correctness a restart condition','The known-good index remains readable','增量路径仍可能产生过期位置','The incremental path may still leave stale offsets','恢复前先固定回归样例','Freeze regression cases before resuming'),
    e('2026-09-09','用回归样例恢复索引改造','Resume index work against frozen regressions',['补齐插入、删除和重命名样例','重建路径与增量路径共用断言'],'Cover insert, delete, and rename cases; share assertions across rebuild and incremental paths','Both update paths now face the same correctness checks','','','观察删除后残余词项','Check for leftover terms after deletion'),
    e('2026-09-11','删除笔记后搜索仍命中旧片段','Search still finds an old snippet after note deletion',['先从反向映射取出旧词项','提交新索引后再移除原文件记录'],'Read old terms from the reverse map; remove the old file record only after the new index commits','Deleted notes disappear after a successful update','重建期间查询使用哪版索引需确认','The query-visible index during rebuild needs clarification','让查询固定读取已提交版本','Make queries read only a committed index'),
    e('2026-09-12','查询期间切换索引会读到混合状态','Index replacement during a query can expose mixed state',['每次查询先捕获索引版本','整次结果都使用同一快照'],'Capture an index version at query start; use that snapshot for the full result','A query cannot mix offsets from two versions','','','覆盖并发重建和搜索','Cover concurrent rebuild and search'),
    e('2026-09-14','补上只读检查命令','Add a read-only inspection command',['显示索引版本、文档数和损坏项','检查模式不创建缺失目录'],'Show index version, document count, and corrupt records; inspection must not create missing directories','The command reports state without changing the vault','','','检查空目录和损坏索引输出','Check empty-directory and corrupt-index output'),
    e('2026-09-17','离线模式下不要悄悄跟随外链','Do not silently follow external links in offline mode',['搜索只覆盖本地正文','外链标题保留为展示元数据'],'Search local note bodies only; keep external-link titles as display metadata','Offline queries make no network requests','相对链接的根目录规则未定','The root for relative links is undecided','确定链接从笔记目录还是知识库根解析','Choose whether links resolve from the note or vault root'),
    e('2026-09-18','相对链接统一从当前笔记解析','Resolve relative links from the current note',['规范化 `.` 和 `..` 路径段','拒绝逃出知识库根目录'],'Normalize `.` and `..` segments; reject paths that escape the vault root','Nested notes resolve nearby links consistently','','','测试盘符和大小写边界','Test drive-letter and case boundaries'),
    e('2026-09-19','Windows 路径大小写造成重复条目','Windows path casing creates duplicate records',['索引键在 Windows 上折叠大小写','原始拼写仍保留用于输出'],'Fold case in index keys on Windows; preserve original spelling for output','Case-only path differences no longer create two documents','跨平台导出是否保留区分大小写待定','Case-sensitive distinctions in cross-platform export are undecided','增加区分大小写文件系统的验证说明','Add a verification note for case-sensitive filesystems'),
    e('2026-09-20','把格式版本写进索引头','Put the format version in the index header',['头部加入 schema 版本和生成器版本','未知版本只读报错，不覆盖'],'Add schema and generator versions; reject unknown versions without overwriting them','Incompatible indexes fail safely','','','验证旧索引升级路径','Verify the old-index upgrade path'),
    e('2026-09-21','旧索引迁移需要保留原文件','Migrate old indexes without losing the original',['迁移写入临时文件','校验成功后再替换并留一份备份'],'Write migration output to a temporary file; replace only after validation and keep one backup','A failed migration leaves the source index intact','','','用截断文件注入迁移失败','Inject a migration failure with a truncated file'),
    e('2026-09-24','截断索引触发了过于激进的恢复','A truncated index triggers overly aggressive recovery',['区分语法损坏与未知版本','自动重建前要求原文目录可读'],'Distinguish malformed data from unknown versions; require readable originals before rebuilding','Recovery no longer erases an index it cannot interpret','损坏类型的错误信息还不够具体','Corruption errors are not specific enough','把文件位置和恢复建议写进诊断','Include file position and recovery guidance in diagnostics'),
    e('2026-09-25','诊断现在能指向具体索引字段','Diagnostics now identify the failing index field',['报告字节偏移和记录 ID','避免把笔记正文写进日志'],'Report byte offset and record ID; keep note bodies out of logs','A maintainer can locate the bad record without exposing content','','','检查多字节字符附近的偏移','Check offsets near multibyte characters'),
    e('2026-09-26','UTF-8 偏移必须按字节计算','UTF-8 offsets must count bytes',['解码时保留原始字节位置','拒绝不完整的尾部字符'],'Track source-byte positions while decoding; reject an incomplete trailing character','Diagnostics point to the actual byte boundary','','','覆盖四字节字符和截断输入','Cover four-byte characters and truncated input'),
    e('2026-09-27','大目录导入开始分批提交','Import large vaults in committed batches',['限制每批文件数和内存占用','每批成功后更新检查点'],'Bound files and memory per batch; update the checkpoint after each successful batch','A large import can resume after interruption','','','用合成目录观察峰值内存','Measure peak memory with a synthetic vault'),
    e('2026-09-28','暂停批量导入调优，先复现内存峰值','Pause import tuning and reproduce peak memory first',['冻结一份固定规模目录','分别记录解析与索引阶段占用'],'Freeze a fixed-size vault; record parsing and indexing memory separately','The measurement can distinguish the two expensive stages','当前数据不足以判断缓存是否主因','Current data cannot show whether caching is the cause','再比较流式读取和整文件读取','Compare streaming and whole-file reads'),
    e('2026-09-29','流式解析降低了大文件峰值','Streaming parsing lowers peak memory for large files',['按块读取 Markdown','跨块保留未完成的 UTF-8 序列'],'Read Markdown in chunks; carry incomplete UTF-8 sequences across chunk boundaries','Peak memory no longer scales with the largest file','跨块链接识别尚未验证','Link recognition across chunks is unverified','用链接标记拆在块边界的样例检查','Check a link marker split across chunk boundaries'),
    e('2026-09-30','链接跨块时解析器漏掉闭合括号','The parser misses a closing bracket split across chunks',['保留足够的尾部上下文','只在完整标记确认后发出链接'],'Keep a small trailing context; emit a link only after its full marker is confirmed','Chunk boundaries no longer change parsed links','','','覆盖多行链接和代码片段','Cover multiline links and code blocks'),
    e('2026-10-01','代码围栏里的链接不应进入索引','Links inside code fences should stay out of the index',['跟踪围栏开关和标记长度','不把代码示例当作笔记关系'],'Track fence state and delimiter length; exclude code examples from note relations','Only prose links create relation records','未闭合围栏的恢复规则仍需界定','Recovery behavior for an unclosed fence is still open','保留文件尾部的围栏状态供诊断','Expose fence state at end of file in diagnostics'),
    e('2026-10-02','未闭合围栏按代码正文处理','Treat an unclosed fence as code through end of file',['扫描结束时给出行号提示','索引正文但忽略后续链接语法'],'Report the ending line; index the text while ignoring later link syntax','Malformed notes remain searchable without false links','','','回归混合换行符文件','Regress files with mixed line endings'),
    e('2026-10-03','混合换行符让位置提示偏移一行','Mixed line endings shift location hints by one line',['统一扫描时的换行计数','不改写原文件字节'],'Normalize newline counting during scanning; leave source bytes untouched','Line diagnostics match the displayed file','','','检查 CRLF、LF 和末尾无换行','Check CRLF, LF, and a missing final newline'),
    e('2026-10-04','为查询结果补上稳定排序','Give search results a stable order',['先按分数降序','同分时按相对路径排序'],'Sort by descending score; break ties by relative path','Repeated queries return the same ordering','','','确认路径排序跨平台一致','Check path ordering across platforms'),
    e('2026-10-08','排序结果在大小写不同路径下仍抖动','Ordering still shifts for paths with different casing',['加入小写比较键和原始路径兜底','固定 Unicode 规范化步骤'],'Add a lowercase comparison key and original-path fallback; define Unicode normalization','Tie ordering is deterministic for the current fixtures','Unicode 等价字符是否合并待定','Whether canonically equivalent Unicode is merged is undecided','保留原始路径并增加对照样例','Preserve original paths and add comparison cases'),
    e('2026-10-09','标签过滤需要和全文查询组合','Combine tag filters with full-text search',['解析多个 `--tag` 参数','标签条件按交集处理'],'Parse repeated `--tag` options; combine them as an intersection','The CLI can narrow full-text results by all requested tags','','','写清没有匹配标签时的退出码','Document the exit code when no tag matches'),
    e('2026-10-10','空结果和命令失败要区分','Distinguish empty results from command failures',['无命中返回成功状态和空列表','配置或索引错误使用非零退出码'],'Return success with an empty list for no matches; use nonzero codes for config or index errors','Shell scripts can distinguish a valid empty search','','','回归管道中的 stdout 与 stderr','Regress stdout and stderr in a pipeline'),
    e('2026-10-11','机器输出应保持干净可解析','Keep machine output clean and parseable',['JSON 结果写 stdout','诊断信息写 stderr'],'Write JSON results to stdout; send diagnostics to stderr','Pipelines receive valid JSON even when warnings occur','','','检查多个结果和中文路径','Check multiple results and Chinese paths'),
    e('2026-10-12','补一条中文文件名的端到端搜索','Add an end-to-end search for a Chinese filename',['用临时知识库创建笔记和标签','断言 JSON 字段与返回码'],'Create a note and tag in a temporary vault; assert JSON fields and exit code','The CLI handles a non-ASCII path through import and search','','','把 Windows 临时目录也纳入手动验证','Include a Windows temporary directory in manual verification'),
    e('2026-10-14','临时目录清理偶尔抢在子进程之前','Temporary-directory cleanup sometimes beats the child process',['测试等待子进程关闭文件句柄','清理逻辑放入 finally'],'Wait for the child process to close file handles; clean up in `finally`','The end-to-end test no longer races cleanup','Windows 文件锁场景覆盖有限','Windows file-lock coverage is limited','在目标 Windows 环境重复运行该用例','Repeat the case in the target Windows environment'),
    e('2026-10-18','恢复说明要覆盖索引丢失和损坏','Recovery guidance should cover missing and corrupt indexes',['记录只读检查和重建命令','明确重建不会修改 Markdown'],'Document inspection and rebuild commands; state that rebuilding does not modify Markdown','A user can recover the index from source files','备份恢复路径仍需用户选择','The backup-restore path still requires a user choice','补充迁移失败后的回滚步骤','Add rollback steps for a failed migration'),
    e('2026-10-19','迁移失败时自动回滚旧索引','Roll back to the old index when migration fails',['保留旧版本直到新索引校验通过','回滚也使用原子替换'],'Keep the old version until validation passes; use atomic replacement for rollback too','A failed migration leaves a usable index in place','','','注入写入失败验证两条路径','Inject write failures to verify both paths'),
    e('2026-10-21','覆盖磁盘写满和权限拒绝','Cover disk-full and permission-denied failures',['分别在临时目录注入写入错误','检查索引和原文都保持完整'],'Inject write failures in a temporary directory; check that index and sources stay intact','Both failure modes report a recoverable state','真实磁盘耗尽未做设备验证','Actual disk exhaustion was not tested on a device','在支持的环境里补一次受控验证','Add a controlled check in a suitable environment'),
    e('2026-10-23','把命令级回归收拢成一条完整流程','Consolidate command regressions into one complete flow',['从初始化跑到导入、搜索和重建','保留单元测试便于定位'],'Run from initialization through import, search, and rebuild; keep unit tests for diagnosis','The primary offline workflow has a repeatable regression path','','','再检查帮助文本和退出码兼容性','Recheck help text and exit-code compatibility'),
    e('2026-10-24','收尾前再核对离线和只读边界','Recheck offline and read-only boundaries before wrapping up',['搜索期间断网运行','对源文件做前后哈希比较'],'Run searches with networking unavailable; compare source-file hashes before and after','The exercised workflow makes no network request and leaves notes unchanged','超长单文件的性能覆盖仍不完整','Coverage for unusually large files remains partial','把性能数据限制写进后续清单','Record the performance boundary for follow-up'),
    e('2026-10-25','冻结首版范围，保留待验证项','Freeze the first-version scope and record remaining checks',['核对导入、恢复、索引和机器输出','将跨平台磁盘错误留作后续验证'],'Review import, recovery, indexing, and machine output; leave cross-platform disk failures for follow-up','The demo scope is documented against concrete code paths','极端磁盘故障未覆盖','Extreme disk failures remain unverified','后续先补目标系统的文件锁和大文件测量','Next, measure file locking and large files on target systems'),
  ],
  'morning-habits': [
    e('2026-08-27','专注计时器先定义会话状态','Define session states for the focus timer',['拆分准备、运行、暂停和结束','重开页面时恢复已保存状态'],'Separate ready, running, paused, and finished; restore saved state after reopening','The timer transitions have explicit owners','','','决定系统时间变化时的恢复策略','Choose recovery behavior after a system-clock change'),
    e('2026-08-28','用单调时钟计算剩余时长','Use a monotonic clock for remaining time',['保存截止时刻而非每秒递减值','前后台切换后重新计算'],'Store a deadline instead of decrementing every second; recalculate after foreground changes','Elapsed time no longer depends on missed UI ticks','','','模拟进程暂停后恢复','Simulate a paused process resuming'),
    e('2026-08-29','持久化专注记录与计时状态分开','Separate focus history from timer state',['Room 记录已完成会话','DataStore 保存当前草稿'],'Store completed sessions in Room; keep the current draft in DataStore','A crash cannot turn an unfinished timer into a completed record','','','为草稿增加版本字段','Add a version field to the draft'),
    e('2026-09-01','通知权限拒绝时仍可正常计时','Keep timing usable when notification permission is denied',['前台计时不依赖通知','拒绝后仅隐藏通知入口'],'Keep foreground timing independent of notifications; hide only notification controls after denial','The core timer remains usable without permission','锁屏提醒体验尚未验证','Lock-screen reminder behavior is unverified','补一轮 Android 版本差异检查','Check behavior across Android versions'),
    e('2026-09-03','通知动作要绑定当前会话','Bind notification actions to the active session',['在 Intent 中带上会话 ID','过期动作直接忽略'],'Include the session ID in each intent; ignore actions for expired sessions','An old notification cannot pause a newer timer','','','覆盖快速结束再重开','Cover quickly ending and restarting a session'),
    e('2026-09-04','快速重开会留下旧倒计时回调','A quick restart leaves an old countdown callback',['取消旧 job 后再创建新 job','回调校验 session ID'],'Cancel the old job before starting a new one; validate the session ID in callbacks','Only the current session updates the display','Activity 重建顺序仍需确认','Activity recreation order still needs checking','用旋转和后台恢复组合验证','Test rotation together with background recovery'),
    e('2026-09-06','把生命周期恢复测试补完整','Complete lifecycle recovery coverage',['覆盖旋转、进程重建和锁屏返回','检查暂停时长不被重复累计'],'Cover rotation, process recreation, and lock-screen return; ensure pause time is not double-counted','The tested state transitions preserve remaining duration','','','检查设备时间向前跳变','Check a forward device-clock jump'),
    e('2026-09-11','专注结束提醒的重复触发被复现','Reproduce duplicate focus-end reminders',['重复注册来自恢复和启动两条路径','给调度任务加唯一会话键'],'Recovery and startup both register the reminder; key scheduled work by session','Only one end reminder remains per session','厂商省电策略不在模拟器覆盖内','Vendor battery policies are not covered by the emulator','记录需实机验证的行为边界','Record behavior that needs a physical-device check'),
    e('2026-09-16','Room 迁移缺了新增索引','A Room migration is missing a newly added index',['补迁移 SQL 并更新 schema 快照','旧数据库升级后检查查询计划'],'Add migration SQL and update the schema snapshot; inspect the query plan after upgrading an old database','Existing sessions survive the migration','','','覆盖空库和含记录数据库','Cover both an empty and populated database'),
    e('2026-09-18','暂停后继续应保留剩余时长','Resume should preserve the remaining duration',['暂停时记录剩余时长','继续时重新计算新的截止时间'],'Save remaining duration on pause; compute a new deadline on resume','Repeated pause and resume does not accumulate drift','','','验证短于一秒的边界','Check a sub-second boundary'),
    e('2026-09-19','低于一秒时倒计时显示会闪回','The countdown display flickers below one second',['展示值向上取整但内部仍保留毫秒','结束事件只由状态机触发一次'],'Round the display up while retaining milliseconds internally; emit completion once from the state machine','The timer reaches zero without a visible bounce','','','增加时钟回拨用例','Add a clock-rollback case'),
    e('2026-09-20','系统时间回拨不应延长运行会话','A clock rollback should not extend a running session',['使用启动后经过时间校正截止点','跨重启则依据墙钟并标记不确定性'],'Correct the deadline from elapsed time while alive; after reboot use wall time and mark uncertainty','Runtime clock changes no longer extend a session','重启后时钟可信度无法完全判断','Clock trust after reboot cannot be fully determined','让恢复界面显式显示剩余时长来源','Show the source of restored remaining time'),
    e('2026-09-21','将恢复状态说明放进会话详情','Show recovery state in session details',['保存恢复时间和校正标记','不改写用户已完成的历史记录'],'Save recovery time and correction status; do not rewrite completed history','A resumed session is distinguishable from a fresh one','','','确认导出字段不泄漏设备信息','Check that exports do not expose device details'),
    e('2026-09-23','减少历史列表的重复数据库读取','Reduce repeated database reads in session history',['分页加载日期分组','返回列表时保留滚动位置'],'Page date groups; preserve scroll position when returning to the list','Opening a detail no longer reloads every session','','','测量长历史下的查询数量','Measure query count with a long history'),
    e('2026-09-24','空历史页的快捷开始路径被挡住','The empty-history screen blocks the quick-start path',['将开始按钮移出列表空态容器','空列表和加载状态分开渲染'],'Move the start button outside the list empty-state container; render empty and loading states separately','A new user can start without waiting for history','','','回归加载失败后的重试','Regress retry after a load failure'),
    e('2026-09-25','数据库查询失败时保留当前计时','Keep the timer alive when a database query fails',['历史读取失败不取消计时 job','展示可重试的非阻塞提示'],'Do not cancel the timer job when history loading fails; show a non-blocking retry message','A read error no longer interrupts focus time','低存储空间下写入恢复未测','Recovery writes under low-storage conditions are untested','检查事务失败后的状态恢复','Check state recovery after a transaction failure'),
    e('2026-09-27','整理首轮 Android 回归和设备边界','Consolidate the first Android regression pass and device limits',['运行状态迁移和数据库迁移测试','保留通知权限与厂商后台策略为待验证项'],'Run state-transition and database-migration checks; leave notification permission and vendor background policies for verification','The code paths have repeatable automated coverage','真机通知覆盖仍不完整','Physical-device notification coverage remains partial','后续用两种 Android 版本做设备走查','Walk through two Android versions on devices'),
  ],
  'graph-lab': [
    e('2026-09-22','图检索先固定节点和边的输入格式','Fix node and edge input formats before graph search',['规范化 ID、标签与来源字段','用小型合成图作为基准'],'Normalize IDs, labels, and source fields; use a small synthetic graph as the baseline','The retrieval fixture is reproducible','','','明确方向边的查询语义','Define query semantics for directed edges'),
    e('2026-09-23','邻居扩展要按边类型限制深度','Limit neighbor expansion by edge type',['引用边最多扩一层','相似边不参与递归扩展'],'Expand citation edges by at most one hop; do not recursively expand similarity edges','A query cannot balloon through similarity loops','','','加入环和孤立点样例','Add cycle and isolated-node cases'),
    e('2026-09-25','基线排序先只看词项重合','Start with term overlap as a ranking baseline',['记录命中词数和来源类型','同分按稳定节点 ID 排序'],'Record matched-term count and source type; break ties by stable node ID','The baseline order is deterministic','','','保存一组查询与预期排序','Save queries with expected ordering'),
    e('2026-09-28','稀有词权重让少见概念更突出','Weight rare terms to surface less common concepts',['按文档频次计算 IDF','零命中字段不进入归一化'],'Compute IDF from document frequency; exclude zero-hit fields from normalization','Rare terms influence the score more than common labels','小图上的权重波动较大','Weights vary sharply on the tiny graph','比较平滑后的 IDF','Compare a smoothed IDF variant'),
    e('2026-09-30','混合排序分数难以解释','Mixed ranking scores are hard to explain',['把词项、邻居和来源分数分列','总分使用固定权重'],'Expose term, neighbor, and provenance scores separately; keep total weights fixed','Each ranked result has an inspectable score breakdown','','','记录不同权重下的名次变化','Record rank changes under alternate weights'),
    e('2026-10-02','加入邻居分数后同一节点被重复计权','Adding neighbor score double-counts the same node',['按节点 ID 合并候选来源','每个来源只保留最高贡献'],'Merge candidate sources by node ID; keep only the highest contribution per source','A node reached by two paths is not counted twice','','','添加多路径汇合的回归图','Add a graph where two paths converge'),
    e('2026-10-03','图遍历顺序影响了候选上限','Traversal order affects the candidate limit',['候选收集改为无序去重集合','截断放到统一排序之后'],'Collect candidates in a deduplicating set; truncate only after global ranking','The same top results appear regardless of edge insertion order','大量同分候选的策略未定','The policy for many tied candidates is undecided','定义稳定的 ID 次级排序','Define stable ID tie-breaking'),
    e('2026-10-05','把排序结果与召回率分开测','Measure ranking separately from recall',['先报告候选覆盖率','再比较前五名的顺序'],'Report candidate coverage first; then compare the ordering of the top five','A ranking change cannot hide a recall regression','','','建立固定的合成查询集','Build a fixed synthetic query set'),
    e('2026-10-08','查询集缺少没有匹配边的情况','The query set lacks cases with no matching edges',['加入空结果、孤立点和自环输入','自环不算作邻居证据'],'Add empty-result, isolated-node, and self-loop cases; exclude self-loops as neighbor evidence','The metric handles graphs with no useful neighbors','','','核对空集分母的定义','Check the denominator for empty sets'),
    e('2026-10-11','基准分母统一按有效查询计算','Use valid queries as the shared benchmark denominator',['无效语法单独计数','合法但无结果仍计入覆盖率'],'Count malformed queries separately; include valid no-result queries in coverage','Coverage numbers reflect the full valid query set','','','将查询集版本写进报告','Include the query-set version in the report'),
    e('2026-10-12','混合检索开始加入向量候选','Add vector candidates to hybrid retrieval',['向量候选只补充词项候选','同一节点合并后再评分'],'Use vector results to supplement term candidates; merge duplicate nodes before scoring','Hybrid retrieval has one candidate list','','','用固定种子生成向量夹具','Generate vector fixtures with a fixed seed'),
    e('2026-10-19','向量分数尺度压过了词项相关度','Vector-score scale overwhelms term relevance',['在候选内做分位数归一化','保留归一化前后的诊断列'],'Normalize vector scores by candidate-set quantiles; retain raw and normalized diagnostic columns','The combined score has a traceable scale','小候选集的分位数不稳定','Quantiles are unstable for tiny candidate sets','对小于四项的集合退回线性缩放','Use linear scaling when fewer than four candidates exist'),
    e('2026-10-20','小候选集回退避免分数塌缩','Fallback scaling prevents score collapse in small candidate sets',['固定极差为零时的统一分数','不从空集合推断权重'],'Define a shared score when the range is zero; infer no weight from an empty set','One- and two-result queries remain rankable','','','检查重复向量和零向量节点','Check duplicate vectors and zero-vector nodes'),
    e('2026-10-21','零向量应标为不可比较','Mark zero vectors as incomparable',['过滤零范数候选','在诊断中计数但不参与排序'],'Filter zero-norm candidates; count them in diagnostics without ranking them','Invalid vectors do not become arbitrary matches','','','说明向量生成质量不在本实验范围','State that vector-generation quality is outside this experiment'),
    e('2026-10-24','整理图检索阶段的测量边界','Document the measurement limits of graph retrieval',['复跑固定查询集和候选上限','区分合成结果与真实语料效果'],'Rerun the fixed query set and candidate cap; separate synthetic outcomes from real-corpus performance','The prototype has reproducible checks','真实语料结论仍属暂定','Conclusions on real corpora remain provisional','后续先收集有来源标注的盲测查询','Next, collect blind queries with source annotations'),
  ],
  'city-walks': [
    e('2026-09-01','同步协议先明确版本和操作 ID','Define version and operation IDs in the sync protocol',['请求带客户端版本和幂等键','响应携带服务端游标'],'Include client version and idempotency key in requests; return a server cursor','Retries can be identified without guessing','','','写一个重复提交的协议样例','Write a duplicate-submission protocol case'),
    e('2026-09-05','断线重试不能重复应用写入','Retries after disconnect must not apply writes twice',['服务端按幂等键保存短期结果','客户端复用原请求键'],'Store recent outcomes by idempotency key on the server; reuse the original key on retry','A lost response does not duplicate the mutation','键保留时长尚未定','Idempotency-key retention is undecided','确定保留窗口和清理策略','Choose the retention window and cleanup policy'),
    e('2026-09-12','重试预算加上抖动避免同时回连','Add jitter to the retry budget to avoid synchronized reconnects',['指数退避设上限','网络恢复后随机延迟首轮重试'],'Cap exponential backoff; add random delay before the first retry after connectivity returns','Clients do not all reconnect at once','','','用可注入时钟检查退避上限','Check the backoff cap with an injectable clock'),
    e('2026-09-15','重连后游标倒退导致旧变更重放','A reconnect cursor moving backward replays old changes',['拒绝小于已确认游标的响应','显式全量重置时才允许回退'],'Reject responses older than the acknowledged cursor; allow rollback only for an explicit full reset','Normal reconnects cannot replay an earlier page','服务器重置通知格式待定','The server-reset notification format is undecided','为重置加入独立响应状态','Add a distinct reset response state'),
    e('2026-09-16','让协议错误和可重试错误分开','Separate protocol errors from retryable failures',['校验响应版本与必需字段','只对超时和临时 5xx 重试'],'Validate response version and required fields; retry only timeouts and transient 5xx responses','Malformed responses stop with a useful error','','','覆盖断流时响应体不完整','Cover a truncated response body'),
    e('2026-09-18','冲突记录先保留两侧版本','Preserve both versions when a conflict occurs',['存本地和远端内容摘要','同步器不替用户合并文本'],'Store local and remote summaries; do not merge text in the sync engine','A conflict cannot silently discard either side','摘要字段可能包含敏感正文','Summary fields may contain sensitive text','改为记录内容哈希和字段名','Record content hashes and field names instead'),
    e('2026-09-22','配置读取失败时服务错误退出','The service exits poorly when configuration loading fails',['把配置错误转换为启动诊断','在写入监听端口前完成校验'],'Turn configuration errors into startup diagnostics; validate before binding the listener','Invalid configuration leaves no half-open server','','','验证默认配置和缺字段配置','Check default and incomplete configurations'),
    e('2026-09-30','增加一个可取消的同步请求入口','Add a cancellable sync-request entry point',['令牌取消时停止等待重试','当前写入完成后再退出'],'Stop waiting between retries when the token is canceled; exit after the current write completes','Cancellation does not interrupt an in-flight durable write','','','确认退出码能表示取消','Ensure the exit code represents cancellation'),
  ],
  'pixel-studio': [
    e('2026-09-21','插件命令注册重复触发','Plugin command registration runs twice',['把注册移到激活入口','热重载前释放旧订阅'],'Register commands in the activation entry point; dispose old subscriptions before hot reload','One activation produces one command handler','','','覆盖连续两次激活','Cover two consecutive activations'),
    e('2026-09-26','增量索引读取了未保存缓冲区','Incremental indexing reads an unsaved buffer',['明确磁盘索引与内存诊断两条路径','保存事件触发正式索引'],'Separate disk indexing from in-memory diagnostics; trigger durable indexing on save','Unsaved edits no longer leak into the persistent index','','','检查撤销后重新保存','Check saving again after undo'),
    e('2026-09-30','取消任务后旧诊断仍留在编辑器','Old diagnostics remain after a task is canceled',['每次任务使用版本令牌','结果提交前检查当前文档版本'],'Give each task a version token; check the current document version before publishing results','A stale task cannot overwrite newer diagnostics','关闭文件时的清理时序需确认','Cleanup ordering on file close needs checking','补文档关闭与快速重开用例','Add close-and-quick-reopen cases'),
    e('2026-10-05','URI 比较忽略了远程工作区方案','URI comparison ignores remote-workspace schemes',['以完整 URI 作为缓存键','路径转换仅对本地 file URI 生效'],'Use the complete URI as the cache key; convert paths only for local file URIs','Remote documents no longer collide with local paths','','','验证大小写与编码字符 URI','Check URI casing and encoded characters'),
    e('2026-10-06','快速切换文件会展示上一个任务结果','Rapid file switching shows the previous task result',['诊断结果附文档版本和 URI','提交时同时匹配两者'],'Attach document version and URI to diagnostics; require both to match on commit','Results stay with the document that produced them','','','测试同路径重新打开的新版本','Test a new version reopened at the same path'),
    e('2026-10-14','插件停用时释放监听器和计时器','Dispose listeners and timers when the extension is deactivated',['集中管理订阅','停用时取消待处理索引任务'],'Manage subscriptions centrally; cancel pending indexing on deactivation','Reloading the extension leaves no duplicate watchers','宿主退出中的未完成写入需检查','Unfinished writes during host shutdown need checking','加入宿主停用的集成检查','Add an integration check for host deactivation'),
  ],
  'course-helper': [
    e('2026-09-26','CI 偶发失败集中在共享临时目录','CI flakes cluster around a shared temporary directory',['每个 worker 使用独立子目录','测试结束后按所有者清理'],'Give each worker its own subdirectory; clean up by owner after tests','Parallel jobs stop deleting each other’s fixtures','失败进程可能遗留目录','A failed process may leave its directory behind','给残留目录加运行 ID','Add a run ID to leftover directories'),
    e('2026-09-29','失败重试掩盖了真正的断言错误','Retries are hiding the actual assertion failure',['区分基础设施错误与测试失败','普通断言失败不自动重跑'],'Separate infrastructure errors from test failures; do not retry ordinary assertion failures','A deterministic bug stays visible in CI','','','用固定失败样例校验分类','Validate classification with a known failing case'),
    e('2026-10-01','并发日志交错后很难定位失败任务','Interleaved parallel logs make failures hard to trace',['每个 worker 带任务前缀','失败时汇总首个错误和重试次数'],'Prefix output by worker; summarize the first error and retry count','The CI summary identifies the failing task','','','确认摘要不会吞掉后续错误','Ensure the summary does not hide later errors'),
    e('2026-10-10','在矩阵作业中固定 Node 运行时版本','Pin the Node runtime version in the matrix job',['显式配置主版本','缓存键加入运行时版本'],'Set the major version explicitly; include the runtime version in the cache key','Jobs no longer reuse incompatible tool caches','','','检查升级时的缓存失效','Check cache invalidation during an upgrade'),
    e('2026-10-20','重试摘要没有保留第一次失败原因','Retry summaries lose the first failure reason',['保存原始错误类型和精简消息','最终失败附上尝试序号'],'Keep the original error type and short message; include the attempt number on final failure','The report explains both retry and terminal failure','','','核对超时和取消的摘要','Check timeout and cancellation summaries'),
    e('2026-10-24','收拢测试工具的并发和重试边界','Consolidate concurrency and retry boundaries',['复核隔离目录、运行时缓存键和错误摘要','把真实 CI 平台差异列为待验证'],'Review isolated directories, runtime cache keys, and error summaries; record CI-platform differences for verification','The harness rules are explicit','不同托管平台尚未全覆盖','Not all hosted CI platforms are covered','后续在第二个平台复跑矩阵','Rerun the matrix on a second platform'),
  ],
  'portfolio': [
    e('2026-08-27','站点先用静态构建避免运行时依赖','Use a static build to avoid runtime dependencies',['定义项目页和首页的路由','构建产物不包含私有草稿'],'Define home and project routes; exclude private drafts from build output','The deployment surface is small','','','决定项目内容的数据格式','Choose a format for project content'),
    e('2026-08-30','项目页改成可验证的内容清单','Make project pages use verifiable content fields',['分开背景、实现和结果','没有测量值时不渲染数字'],'Separate context, implementation, and results; omit metrics when none were measured','Pages do not imply unsupported outcomes','','','补键盘导航和跳转链接','Add keyboard navigation and skip links'),
    e('2026-08-31','窄屏下导航遮住了页面标题','Navigation covers the page title on narrow screens',['调整断点并让菜单参与文档流','菜单打开时锁定背景滚动'],'Adjust the breakpoint and keep the menu in document flow; lock background scrolling while open','The title remains visible on a narrow viewport','触屏关闭菜单的焦点回归未测','Focus restoration after touch dismissal is untested','验证菜单关闭后的焦点位置','Check focus after the menu closes'),
    e('2026-09-12','构建路径在子目录部署时失效','Build paths fail when deployed below a subdirectory',['移除根路径假设','资源 URL 从配置的 base path 生成'],'Remove root-path assumptions; generate asset URLs from the configured base path','The preview works from a nested deployment path','','','补上带尾斜杠的部署前缀','Add a deployment prefix with a trailing slash'),
    e('2026-09-14','检查作品页的可访问名称和资源路径','Check accessible names and asset paths on project pages',['为图像补替代文本','把未使用的图片从构建清单排除'],'Add image alternatives; exclude unused images from the build manifest','The generated pages expose meaningful image names','','','检查构建产物中的断链','Check for broken links in the build output'),
  ],
  'api-retry': [
    e('2026-09-03','重试中间件先区分幂等请求','Make the retry middleware distinguish idempotent requests',['只对 GET 和显式标记的请求启用重试','保留原请求体字节'],'Retry GET and explicitly marked requests only; preserve the original request-body bytes','Unsafe writes are not replayed automatically','','','增加重试次数上限配置','Add a configurable retry limit'),
    e('2026-09-12','超时重试后取消信号没有传下去','The cancellation signal is lost after a timeout retry',['每轮请求使用派生 AbortController','父信号取消时清除退避计时器'],'Use a per-attempt AbortController; clear the backoff timer when the parent signal is canceled','Cancellation stops both the active attempt and pending delay','定时器竞态仍需覆盖','Timer races still need coverage','加上取消恰逢重试的用例','Add a case where cancellation coincides with a retry'),
    e('2026-09-13','服务器 Retry-After 日期解析不稳定','Parsing an HTTP-date Retry-After is inconsistent',['支持秒数与标准 HTTP 日期','异常值回退到本地退避'],'Support seconds and standard HTTP dates; fall back to local backoff for invalid values','Both Retry-After formats produce a bounded delay','','','验证过期日期和超大秒数','Check expired dates and very large second values'),
    e('2026-09-14','限制服务器建议的最长等待','Cap the server-suggested wait',['将 Retry-After 限制在配置上限内','请求截止时间优先于重试窗口'],'Clamp Retry-After to the configured maximum; honor the request deadline first','The middleware cannot wait past the caller’s deadline','','','检查零预算和负预算','Check zero and negative retry budgets'),
    e('2026-09-15','零重试预算应直接返回原响应','A zero retry budget should return the original response',['在创建计时器前判断预算','不包装原始 HTTP 错误'],'Check the budget before creating a timer; do not wrap the original HTTP error','No-retry mode preserves the caller’s response','','','确认公开错误类型兼容性','Check compatibility of the public error type'),
  ],
  'sqlite-migration': [
    e('2026-09-15','迁移脚本需要在事务中执行','Run migration scripts inside a transaction',['记录迁移前后的 schema 版本','执行失败时回滚全部 DDL'],'Record schema versions before and after; roll back all DDL on failure','A partial migration does not advance the version','','','用约束冲突注入失败','Inject a constraint violation'),
    e('2026-09-23','旧版本数据库缺少迁移日志表','Older databases lack the migration ledger',['先检查表存在性再建立日志','首次升级不重复执行基线迁移'],'Create the ledger only when absent; do not rerun the baseline migration on first upgrade','An existing database enters the versioned migration path','','','覆盖空库和已使用数据库','Cover both a blank and an in-use database'),
    e('2026-09-25','迁移日志写入失败会留下新结构','A ledger-write failure leaves the new schema behind',['让结构更新与版本记录共享事务','提交前重新读取版本'],'Put schema changes and version recording in one transaction; reread the version before commit','The schema and ledger cannot diverge','','','测试只读数据库的错误信息','Check the error for a read-only database'),
    e('2026-10-01','只读打开时不要尝试自动迁移','Do not attempt automatic migration on a read-only open',['先核对目标版本','只读模式返回明确的升级所需错误'],'Check the target version first; return a clear upgrade-required error in read-only mode','Opening for inspection does not mutate the file','','','确认旧版本仍可查询','Verify that an older version remains queryable'),
  ],
  'websocket-console': [
    e('2026-09-23','日志面板重连后重复添加事件监听','The log panel adds duplicate listeners after reconnect',['把订阅句柄绑定到连接实例','关闭旧连接时解除监听'],'Bind subscriptions to the connection instance; remove listeners when the old connection closes','One incoming frame produces one log row','','','回归快速断开重连','Regress a rapid disconnect and reconnect'),
    e('2026-09-29','大消息让日志面板一次渲染过多节点','Large messages make the panel render too many nodes at once',['限制可见行数并批量追加','保留原始时间戳供复制'],'Cap visible rows and append in batches; preserve raw timestamps for copying','A burst no longer blocks the panel for the full batch','虚拟列表滚动锚点未验证','The virtual-list scroll anchor is unverified','检查滚动到底部时的追加行为','Check appends while scrolled to the bottom'),
    e('2026-10-05','过滤器清空后旧高亮没有移除','Old highlights remain after clearing the filter',['每次过滤重建展示片段','不修改原始消息文本'],'Rebuild display fragments on each filter change; leave raw message text untouched','Clearing the filter restores the original message display','','','覆盖正则字符输入','Cover input containing regex metacharacters'),
  ],
  'python-packaging': [
    e('2026-09-01','可编辑安装漏掉了包内模板文件','An editable install misses an in-package template',['改用显式 package-data 声明','检查 sdist 和 wheel 文件列表'],'Declare package data explicitly; inspect both sdist and wheel contents','The template ships in both artifacts','','','在干净环境安装 wheel','Install the wheel in a clean environment'),
    e('2026-09-03','源码树导入掩盖了打包路径错误','Imports from the source tree hide a packaging-path bug',['在临时目录卸载源码路径后验证','通过 importlib.resources 读取模板'],'Test from a temporary directory without the source path; read templates with `importlib.resources`','The installed package uses its own resource path','Windows wheel 路径尚未跑过','A Windows wheel path has not been exercised','在 Windows 上检查资源读取','Check resource loading on Windows'),
    e('2026-09-13','构建隔离环境缺少版本生成依赖','The isolated build lacks the version-generation dependency',['将构建依赖写入 pyproject','移除对开发环境已安装包的隐式依赖'],'Declare the build dependency in `pyproject.toml`; remove reliance on packages present only in development','An isolated build can resolve its metadata','','','在无缓存环境重建 sdist','Rebuild the sdist without a cache'),
  ],
  'cache-consistency': [
    e('2026-10-03','并发失效时旧请求回填了过期值','A stale request repopulates the cache during concurrent invalidation',['为每个键维护代次号','回填前比较请求开始时的代次'],'Track a generation per key; compare it with the request’s starting generation before writing back','A response started before invalidation cannot restore stale data','跨进程缓存暂不在范围内','Cross-process caching is outside scope','先固定单进程并发回归','Freeze the single-process concurrency regression'),
    e('2026-10-07','失效与回填交错用例仍偶发通过','The invalidation/write-back race still passes intermittently',['用屏障控制两个任务的交错','避免依赖 sleep 猜时序'],'Use barriers to control task interleaving; do not guess timing with sleeps','The race is reproduced deterministically','','','追加清理完成后再发起读取的用例','Add a read that starts after cleanup completes'),
    e('2026-10-15','取消的回填任务仍留下代次记录','A canceled write-back still leaves a generation record',['在 finally 中清理临时标记','只删除与本任务代次匹配的状态'],'Clear temporary markers in `finally`; remove only state matching this task’s generation','Cancellation does not erase newer cache state','进程强制终止后的内存状态无法测量','In-memory state after forced process termination was not measured','将持久化缓存恢复另列任务','Track persistent-cache recovery separately'),
  ],
  'portable-paths': [
    e('2026-10-22','相对路径规范化在 Windows 盘符下失效','Relative-path normalization fails with Windows drive letters',['仅对同一卷计算相对路径','不同卷返回显式不可相对错误'],'Compute relative paths only within the same volume; report an explicit non-relative error across volumes','Drive letters are not folded into path segments','','','确认 UNC 路径行为','Check UNC path behavior'),
    e('2026-10-25','UNC 根路径比较需要保留服务器段','UNC root comparison must preserve the server segment',['分别解析服务器、共享名和剩余路径','路径清理不跟随符号链接'],'Parse server, share, and remaining path separately; normalization does not follow symlinks','UNC paths retain their root identity','网络共享权限差异未做环境验证','Network-share permission differences were not tested','在目标 Windows 环境补权限矩阵','Check a permission matrix on the target Windows environment'),
  ],
  'git-hooks': [
    e('2026-08-28','提交钩子在空格路径下拆错参数','The commit hook splits arguments for paths containing spaces',['将文件列表用 NUL 分隔传递','避免二次 shell 展开'],'Pass file paths with NUL separators; avoid a second shell expansion','A staged path with spaces is checked as one argument','','','验证 Git Bash 与 PowerShell 调用','Check Git Bash and PowerShell invocation'),
  ],
  'docker-cache': [
    e('2026-08-27','构建缓存漏掉锁文件导致依赖层过期','The build cache misses a lockfile and reuses stale dependencies',['将锁文件加入依赖复制层','源码变化不再触发完整安装'],'Copy the lockfile into the dependency layer; source changes no longer force a full install','Dependency cache invalidates when the lockfile changes','','','比较冷构建和热构建文件层','Compare layers in cold and warm builds'),
  ],
  'type-declarations': [
    e('2026-09-16','声明文件导出了内部配置类型','The declaration file exports an internal configuration type',['收窄公开导出','为可选字段补齐 `undefined` 语义'],'Narrow public exports; model `undefined` explicitly for optional fields','Consumers see only the supported API surface','','','用最小 TypeScript 项目验证','Verify with a minimal TypeScript project'),
  ],
  'utf8-files': [
    e('2026-09-11','截断的 UTF-8 文件被静默替换字符','A truncated UTF-8 file is silently decoded with replacement characters',['使用 fatal 解码模式','错误信息带字节偏移但不回显内容'],'Use fatal decoding; report the byte offset without echoing file contents','Malformed input fails with a pinpointed diagnostic','','','检查 BOM 与空文件','Check BOM and empty files'),
  ],
  'json-schema': [
    e('2026-09-01','未知字段被校验器静默接受','The validator silently accepts unknown fields',['对配置对象启用额外字段拒绝','嵌套扩展保留各自 schema'],'Reject extra fields on configuration objects; let nested extensions own their schemas','Typos in core settings fail early','','','确认可选字段缺省值兼容','Check compatibility of omitted optional fields'),
  ],
  'dependency-upgrade': [
    e('2026-09-10','升级解析器后错误列号少一位','Parser upgrade shifts reported columns by one',['固定列号使用 1-based 展示','内部偏移继续保持 0-based'],'Keep internal offsets zero-based; display columns as one-based','Diagnostics point to the expected character','','','回归多行输入和制表符','Regress multiline input and tabs'),
  ],
  'process-exit': [
    e('2026-09-25','子进程退出后临时文件没有清理','Temporary files remain after a child process exits',['监听 close 而非仅监听 exit','异常路径也进入同一清理函数'],'Listen for `close`, not only `exit`; route error paths through the same cleanup','Cleanup waits until output streams close','','','验证信号终止和启动失败','Check signal termination and spawn failure'),
  ],
  'cli-parser': [
    e('2026-09-29','重复的布尔参数意外切换回关闭','Repeating a boolean option unexpectedly switches it off',['布尔开关改为单向启用','显式关闭只接受 `--no-` 形式'],'Make boolean flags enable-only; accept explicit disabling through `--no-` options','Repeated flags have stable meaning','','','确认帮助文本展示两种形式','Ensure help text shows both forms'),
  ],
  'http-cancel': [
    e('2026-09-25','请求取消后响应体读取仍占用连接','Reading the response body keeps the connection busy after cancellation',['监听 AbortSignal 并取消 body reader','finally 中释放 reader 锁'],'Cancel the body reader on abort; release its lock in `finally`','Canceled downloads release the connection','','','覆盖取消发生在首个数据块前','Cover cancellation before the first chunk'),
  ],
  'file-watch': [
    e('2026-09-15','文件监听去抖误删了最后一次变更','Debouncing drops the final file-watch event',['每次事件重置单一计时器','关闭 watcher 前 flush 等待队列'],'Reset one timer per event; flush pending work before closing the watcher','The last edit is processed exactly once','','','检查快速保存后立即退出','Check a quick save followed by immediate exit'),
  ],
  'test-clock': [
    e('2026-10-07','测试覆盖全局时钟后并行用例互相污染','Parallel tests contaminate each other after replacing the global clock',['移除全局 Date 替换','把时钟依赖显式注入被测模块'],'Remove global `Date` replacement; inject the clock into the module under test','Tests can run in parallel without sharing time state','','','检查失败时注入句柄是否释放','Check that injected handles are released on failure'),
  ],
  'ci-matrix': [
    e('2026-10-20','矩阵任务重复安装依赖拖慢冷启动','Matrix jobs repeat dependency installation on cold start',['按操作系统与锁文件哈希分缓存','不共享跨平台二进制目录'],'Key caches by OS and lockfile hash; do not share native binaries across platforms','Compatible jobs reuse dependencies safely','缓存恢复命中率还需线上观测','Cache hit rate still needs observation in CI','先比较矩阵耗时和缓存大小','Compare matrix duration and cache size'),
  ],
  'benchmark-runner': [
    e('2026-10-25','基准脚本把预热轮次算进平均值','The benchmark runner includes warm-up rounds in its mean',['分开预热与采样数组','同时报告中位数和样本数'],'Keep warm-up and measured samples separate; report the median and sample count','Startup effects no longer skew the measured summary','不同机器之间不具备直接比较条件','Results are not directly comparable across machines','在报告中保留机器和运行时信息','Record machine and runtime details in the report'),
  ],
  'css-cascade': [
    e('2026-10-20','窄屏规则被后加载的组件选择器覆盖','A later component selector overrides the narrow-screen rule',['用开发者工具定位层叠来源','把断点规则移到组件样式之后'],'Trace the cascade in devtools; move the breakpoint rule after component styles','The narrow layout keeps its intended width','','','检查高对比度模式下的边框','Check borders in high-contrast mode'),
  ],
  'sql-index': [
    e('2026-10-23','查询计划显示排序前扫描了整张事件表','The query plan scans the full event table before sorting',['按项目 ID 和时间列建立组合索引','用代表性参数重新检查计划'],'Add a composite index on project ID and timestamp; recheck with representative parameters','The planner can use the indexed range','','','记录写入开销和索引体积','Record write overhead and index size'),
  ],
  'log-redaction': [
    e('2026-08-31','异常日志可能包含请求头里的令牌','Exception logs may include tokens from request headers',['输出前按字段名过滤凭据','保留错误类型和请求 ID'],'Filter credential fields before logging; keep the error type and request ID','Useful diagnostics remain without the token','','','检查大小写不同的头字段名','Check header names with different casing'),
  ],
  'archive-export': [
    e('2026-08-29','归档导出没有固定条目顺序','Archive export does not use a stable entry order',['按规范化相对路径排序','固定时间戳以便可复现构建'],'Sort by normalized relative path; fix timestamps for reproducible archives','Identical inputs produce identical archive bytes','','','验证空目录和 Unicode 名称','Check empty directories and Unicode names'),
  ],
  'error-localization': [
    e('2026-08-28','错误文案拼接导致翻译词序不自然','Concatenated error text produces awkward translation word order',['改为带参数的完整消息模板','保留错误码供程序判断'],'Use complete parameterized message templates; keep error codes for programmatic checks','Translations can reorder the full sentence','','','检查缺少参数时的回退文本','Check fallback text when a parameter is missing'),
  ],
};

// Chinese result strings follow each project's frozen timeline order and pair
// with the English result passed to e() for that same entry.
const resultTranslations = {
  'paper-notes': [
    '重建索引不会改动源文件','各子命令共用同一配置加载入口','从子目录启动仍能定位到同一知识库','搜索可返回命中片段且不重复保存正文','预览能列出所有受影响文件','同名文件不再被一概视为相同','索引构建中断时旧版本仍可读取','重启后会从未提交的批次继续','已知可用的索引仍能正常读取','重建和增量更新共用同一套正确性检查','更新成功后已删除笔记不再命中','单次查询不会混用不同版本的偏移','检查命令只报告状态，不改动知识库','离线查询不会发起网络请求','嵌套笔记能一致解析相邻链接','仅大小写不同的路径不会变成两条记录','不兼容索引会安全报错','迁移失败时源索引保持完整','无法解释的索引不会被恢复流程删除','维护者能定位错误记录而不暴露正文','诊断能指出真实的字节边界','大规模导入中断后可以续跑','测量可区分解析和索引两个高耗时阶段','峰值内存不再随最大单文件线性增长','分块边界不再改变链接解析结果','只有正文中的链接会建立关系记录','格式异常的笔记仍可搜索且不会产生假链接','错误行号与文件显示位置一致','重复查询返回相同排序','当前夹具中的同分结果顺序稳定','CLI 能按所有指定标签缩小全文结果','Shell 脚本能区分有效的空搜索','即使出现警告，管道仍能收到有效 JSON','中文路径可完整通过导入和搜索流程','端到端测试不再与清理步骤竞争','用户可从源文件恢复索引','迁移失败后仍保留可用索引','两类写入失败都会给出可恢复状态','离线主流程有可重复的回归路径','走查流程不联网，也不改动笔记','演示范围已对应到具体代码路径',
  ],
  'morning-habits': [
    '计时状态转换都有明确归属','剩余时间不再依赖漏掉的界面刷新','进程崩溃不会把未完成计时记成完成记录','没有通知权限时核心计时仍可用','旧通知不能暂停新会话','只有当前会话会更新显示','已测状态转换会保留剩余时长','每个会话只保留一条结束提醒','迁移后已有专注记录仍在','反复暂停和继续不会累积计时漂移','倒计时归零时显示不会跳回','运行期间调整系统时钟不会延长会话','恢复的会话可以与新会话区分','打开详情不再重新加载全部记录','新用户无需等待历史列表即可开始','读取失败不再打断专注计时','代码路径有可重复的自动化覆盖',
  ],
  'graph-lab': [
    '检索夹具可以稳定复现','查询不会沿相似关系环无限扩张','基线排序结果是确定的','稀有词对分数的影响高于常见标签','每条排序结果都能检查分数构成','多条路径到达同一节点时不会重复计数','边插入顺序变化不影响头部结果','排序变化不会掩盖召回率回退','指标能处理没有有效邻居的图','覆盖率按全部有效查询计算','混合检索共用一份候选列表','组合分数的尺度可追溯','只有一到两个结果时仍能排序','无效向量不会变成任意匹配项','原型检查可以重复运行',
  ],
  'city-walks': [
    '重试请求可由幂等键明确识别','响应丢失后重试不会重复应用写入','客户端恢复连接时不会同时涌入','正常重连不会重放更早的页面','格式错误的响应会给出可处理的错误','冲突不会静默丢弃任一侧内容','配置无效时服务不会半启动','取消请求不会中断正在持久化的写入',
  ],
  'pixel-studio': [
    '每次插件激活只注册一个命令处理器','未保存编辑不会进入持久索引','过期任务不能覆盖更新的诊断','远程文档路径不会与本地路径冲突','结果会回到产生它的文档','重载扩展不会留下重复监听器',
  ],
  'course-helper': [
    '并行任务不再互相删除夹具','确定性错误会继续显示在 CI 中','CI 摘要能指出失败任务','任务不再复用不兼容的工具缓存','报告会说明重试和最终失败','测试工具的并发与重试规则已明确',
  ],
  'portfolio': [
    '部署只需提供静态文件','项目页不会暗示未经支持的结果','窄屏视口仍能看到页面标题','预览可部署在站点子目录下','生成页面带有有意义的图像名称',
  ],
  'api-retry': [
    '不安全的写请求不会自动重放','取消信号会同时停止当前尝试和等待','两种 Retry-After 格式都会限制在预算内','中间件不会等待超过调用方的截止时间','零重试模式保留调用方收到的响应',
  ],
  'sqlite-migration': [
    '部分迁移失败不会推进版本号','已有数据库进入版本化迁移流程','数据库结构与迁移记录不会分叉','只读检查打开数据库时不会修改文件',
  ],
  'websocket-console': [
    '每个新帧只生成一条日志','突发消息不再让面板长时间卡住','清空过滤器后恢复原始消息显示',
  ],
  'python-packaging': [
    '模板文件会随两种发布包一同打包','已安装包会从自身资源路径读取模板','隔离构建环境可以解析包元数据',
  ],
  'cache-consistency': [
    '失效前启动的响应不能回填旧值','竞争时序可以稳定复现','取消回填不会清除更新的缓存状态',
  ],
  'portable-paths': [
    '盘符不会被错误拆成路径段','UNC 路径会保留根身份',
  ],
  'git-hooks': ['带空格的暂存路径会作为一个参数检查'],
  'docker-cache': ['锁文件变化时依赖缓存会失效'],
  'type-declarations': ['使用者只能看到受支持的公开 API'],
  'utf8-files': ['格式错误的输入会在明确偏移处报错'],
  'json-schema': ['核心配置中的拼写错误会及早失败'],
  'dependency-upgrade': ['诊断能指向预期字符位置'],
  'process-exit': ['清理会等待输出流关闭后再执行'],
  'cli-parser': ['重复传入开关仍保持相同含义'],
  'http-cancel': ['取消下载后连接资源会被释放'],
  'file-watch': ['最后一次文件变更会且只会处理一次'],
  'test-clock': ['并行测试不再共享时钟状态'],
  'ci-matrix': ['兼容的任务可安全复用依赖缓存'],
  'benchmark-runner': ['预热过程不再拉偏测量摘要'],
  'css-cascade': ['窄屏布局保留预期宽度'],
  'sql-index': ['查询规划器可以使用索引范围'],
  'log-redaction': ['诊断信息保留有用内容且不包含令牌'],
  'archive-export': ['相同输入会生成字节一致的归档'],
  'error-localization': ['完整句子模板允许译文调整词序'],
};

export const fictionalEntries = Object.freeze(Object.entries(timelines).flatMap(([project_id, rows]) => {
  const translations = resultTranslations[project_id];
  if (!translations || translations.length !== rows.length) throw new Error(`Bilingual result count mismatch: ${project_id}`);
  return rows.map((row, index) => Object.freeze({ project_id, ...row, results: [translations[index]], en: Object.freeze(row.en) }));
}));
