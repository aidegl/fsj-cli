// fsj mem · "是不是新活"免费本地闸门（零模型、零网络，纯规则，毫秒级）
// 东城 12-13 定：判断是新活才递提醒；闲聊、应承、追问、系统消息一律不递。
import { createHash } from 'node:crypto';

export const SYSTEM_TRAFFIC_MARKERS = [
  '<cross-session-message',
  '<side-sessions-event',
  '<task-notification',
  '<system-reminder',
  '<local-command',
  '<ci-monitor-event',
  'Another Claude session sent a message',
  'This session is being continued from a previous conversation',
];

const ACK_RE = /^(?:好(?:的|嘞|吧|啊)?|嗯+|哦+|额+|ok(?:ay)?|行|可以|是|对(?:的)?|收到|明白|知道了|懂了|了解|谢谢|感谢|辛苦|不用|先这样|等一下|稍等|继续|接着|下一步|然后呢|yes|y|no|n|go|next)[。．.!！~～\s]*$/i;
const TASK_CUE_RE = /(做|写|改|修|建|创建|实现|开发|加|删|查|找|搜|检|测|调试|排查|定位|部署|上线|打包|渲染|导出|生成|设计|画|整理|归纳|总结|提炼|翻译|转写|剪|合成|对比|评估|验收|审核|检查|分析|研究|调研|移植|迁移|重构|优化|修复|接入|注册|配置|安装|更新|升级|替换|重命名|合并|拆分|启动|重启|停止|关闭|跑一?下|试一?下|看一?下|帮我把|帮我|给我|需要|请你?|要求|任务|为什么|怎么|如何|能否|能不能|可不可以|是否|估一?下|算一?下|\b(?:fix|add|create|build|implement|check|test|deploy|refactor|write|update|remove|delete|investigate|debug|run|make|generate|design|review|migrate|install|configure|rename|merge|split|start|stop|restart|why|how|can you|please)\b)/i;
const FOLLOWUP_RE = /^(?:那|那么|这个|那个|上面|刚才|刚刚|还是|改成|换成|不要|别|继续|接着|也|又|但是|但|不过|可是|如果|不然|或者|然后|对了|还有|补充|等等|wait\b|but\b|also\b|then\b)/i;

export function normalizeTaskText(text) {
  return String(text || '')
    .replace(/\r/g, '')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeTaskId(sessionId, taskText) {
  const head = normalizeTaskText(taskText).slice(0, 600).toLowerCase();
  return 'T-' + createHash('sha1').update(`${sessionId || 'nosession'}|${head}`, 'utf8').digest('hex').slice(0, 12);
}

// recentTasks：本会话近 24 小时的 subconscious_tasks 行（按 detected_at 倒序）
export function detectNewTask({ text, sessionId = null, recentTasks = [], now = Date.now(), activeWindowMs = 30 * 60 * 1000 }) {
  const raw = String(text || '');
  const taskText = normalizeTaskText(raw);
  const reject = (reason) => ({ isNew: false, reason, taskId: null, taskText: taskText.slice(0, 200) });

  if (!taskText) return reject('空消息');
  if (taskText.startsWith('/')) return reject('斜杠命令');
  if (SYSTEM_TRAFFIC_MARKERS.some((m) => raw.includes(m))) return reject('系统或跨会话消息');

  const probe = taskText.slice(0, 400);
  if (ACK_RE.test(probe)) return reject('应承或闲聊');
  const cued = TASK_CUE_RE.test(probe);
  if (!cued) return reject('没有做事的意图');

  const taskId = makeTaskId(sessionId, taskText);
  const recent = Array.isArray(recentTasks) ? recentTasks : [];
  const active = recent.find((t) => now - Date.parse(String(t.detected_at).replace(' ', 'T')) < activeWindowMs);
  if (active && active.id === taskId) return reject('同一件活的重复消息');

  if (active && FOLLOWUP_RE.test(probe)) return reject('同一件活的追问或调整');
  if (active && probe.length < 12 && !/^(?:再|重新|新)/.test(probe)) return reject('同一件活的短应答');

  return { isNew: true, reason: '新活', taskId, taskText: taskText.slice(0, 200) };
}
