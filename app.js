// charlie — pod-resident bot UI
//
// Reads its persona from <pod>/SKILL.md (or /private/bots/charlie/SKILL.md).
// Reads its tools from <pod>/mcp (the MCP server). Calls an LLM with the
// persona as system prompt + tool definitions. Loops on tool calls until
// the response is final text.
//
// v1: bring-your-own Anthropic API key, conversation in localStorage,
// MCP tool integration, SKILL.md from pod root or /private/bots/charlie/.
//
// v2 (later): conversation persistence on the pod, multi-LLM backends,
// streaming responses, voice.

const ANTHROPIC_API = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'

const STORAGE_KEY = 'charlie.config.v1'
const HISTORY_KEY = 'charlie.history.v1'

const cfg = loadConfig()
const history = loadHistory()
let tools = []           // MCP tools, in Anthropic tool format
let podSkill = null      // raw SKILL.md content
let thinking = false

// --- config + history persistence ---

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return JSON.parse(raw)
  } catch {}
  return {
    apiKey: '',
    model: 'claude-sonnet-4-5',
    podUrl: '',
    enableTools: true
  }
}

function saveConfig() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg))
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (raw) return JSON.parse(raw)
  } catch {}
  return []
}

function saveHistory() {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history))
}

// --- pod / MCP helpers ---

function podUrl() {
  return cfg.podUrl || location.origin
}

function mcpUrl() {
  return podUrl().replace(/\/$/, '') + '/mcp'
}

function authFetch(url, opts) {
  if (window.xlogin && window.xlogin.id && window.xlogin.authFetch) {
    return window.xlogin.authFetch(url, opts)
  }
  return fetch(url, opts)
}

async function loadSkill() {
  // Try /private/bots/charlie/SKILL.md first (per-bot), then /SKILL.md (pod-wide)
  for (const path of ['/private/bots/charlie/SKILL.md', '/SKILL.md']) {
    try {
      const r = await authFetch(podUrl().replace(/\/$/, '') + path)
      if (r.ok) {
        const text = await r.text()
        if (text && text.length > 0) {
          podSkill = text
          return
        }
      }
    } catch {}
  }
  podSkill = null
}

async function mcpCall(method, params) {
  const body = { jsonrpc: '2.0', id: Date.now(), method, params }
  const r = await authFetch(mcpUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!r.ok) throw new Error(`MCP ${method} → ${r.status}`)
  const data = await r.json()
  if (data.error) throw new Error(`MCP error: ${data.error.message}`)
  return data.result
}

async function loadMcpTools() {
  if (!cfg.enableTools) { tools = []; return }
  try {
    const res = await mcpCall('tools/list', {})
    tools = (res.tools || []).map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema
    }))
  } catch (e) {
    // MCP not available on this pod; carry on without tools
    tools = []
  }
}

async function callMcpTool(name, args) {
  const res = await mcpCall('tools/call', { name, arguments: args })
  if (res?.content) {
    return res.content.map(c => c.text || JSON.stringify(c)).join('\n')
  }
  return JSON.stringify(res)
}

// --- LLM (Anthropic) ---

async function callLlm(messages) {
  if (!cfg.apiKey) throw new Error('No API key configured')

  const body = {
    model: cfg.model,
    max_tokens: 1024,
    messages: messages.map(m => ({ role: m.role, content: m.content }))
  }
  if (podSkill) body.system = podSkill
  if (cfg.enableTools && tools.length > 0) body.tools = tools

  const r = await fetch(ANTHROPIC_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify(body)
  })
  if (!r.ok) {
    let err
    try { err = await r.json() } catch { err = await r.text() }
    throw new Error(`Anthropic API ${r.status}: ${typeof err === 'string' ? err : (err.error?.message || JSON.stringify(err))}`)
  }
  return r.json()
}

// --- conversation loop ---

async function sendMessage(userText) {
  if (thinking) return
  thinking = true
  setStatus('thinking', 'thinking')
  inputEnabled(false)

  // Append user message
  pushHistory({ role: 'user', content: userText })

  try {
    // Tool-use loop
    let safety = 0
    while (safety++ < 10) {
      const messages = historyToMessages()
      const resp = await callLlm(messages)

      // Anthropic returns content as an array of blocks (text + tool_use)
      const blocks = resp.content || []

      // Render text blocks immediately, queue tool_use for execution
      const textBlocks = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
      const toolUseBlocks = blocks.filter(b => b.type === 'tool_use')

      // Append assistant turn with full block array (so we can match tool_use_ids on reply)
      pushHistory({ role: 'assistant', content: blocks })

      if (textBlocks) renderAssistantText(textBlocks)
      for (const tu of toolUseBlocks) renderToolCall(tu.name, tu.input)

      if (resp.stop_reason !== 'tool_use' || toolUseBlocks.length === 0) {
        break  // normal end
      }

      // Execute each tool, then append a user message containing tool_results
      const toolResults = []
      for (const tu of toolUseBlocks) {
        let result
        let isError = false
        try {
          result = await callMcpTool(tu.name, tu.input)
        } catch (e) {
          result = e.message
          isError = true
        }
        renderToolResult(tu.name, result, isError)
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: result,
          is_error: isError
        })
      }
      pushHistory({ role: 'user', content: toolResults })
      // continue the loop to send tool_results back to Claude
    }
  } catch (e) {
    setStatus(`error: ${e.message}`, 'error')
    renderSystemNote(`error: ${e.message}`)
    thinking = false
    inputEnabled(true)
    return
  }

  thinking = false
  setStatus('idle')
  inputEnabled(true)
}

function historyToMessages() {
  // Map history entries to the Anthropic API messages format.
  // Each entry already has role + content (string or block array).
  return history.map(m => ({
    role: m.role,
    content: typeof m.content === 'string'
      ? m.content
      : m.content  // already array of blocks
  }))
}

function pushHistory(m) {
  history.push(m)
  if (history.length > 200) history.splice(0, history.length - 200)
  saveHistory()
}

// --- rendering ---

const messagesEl = () => document.getElementById('messages')

function clearEmpty() {
  const e = document.getElementById('empty')
  if (e) e.remove()
}

function renderUser(text) {
  clearEmpty()
  const el = document.createElement('div')
  el.className = 'msg user'
  el.innerHTML = `<span class="role">you</span>${escapeHtml(text)}`
  messagesEl().appendChild(el)
  scrollToBottom()
}

function renderAssistantText(text) {
  clearEmpty()
  const el = document.createElement('div')
  el.className = 'msg bot'
  el.innerHTML = `<span class="role">charlie</span>${escapeHtml(text)}`
  messagesEl().appendChild(el)
  scrollToBottom()
}

function renderToolCall(name, input) {
  const el = document.createElement('div')
  el.className = 'msg tool'
  el.innerHTML = `<span class="role">tool · ${escapeHtml(name)}</span>${escapeHtml(JSON.stringify(input))}`
  messagesEl().appendChild(el)
  scrollToBottom()
}

function renderToolResult(name, result, isError) {
  const el = document.createElement('div')
  el.className = 'msg tool'
  const truncated = result.length > 400 ? result.slice(0, 400) + '…' : result
  el.innerHTML = `<span class="role">${isError ? 'tool error' : 'tool result'} · ${escapeHtml(name)}</span>${escapeHtml(truncated)}`
  messagesEl().appendChild(el)
  scrollToBottom()
}

function renderSystemNote(text) {
  const el = document.createElement('div')
  el.className = 'msg tool'
  el.innerHTML = `<span class="role">system</span>${escapeHtml(text)}`
  messagesEl().appendChild(el)
  scrollToBottom()
}

function renderHistoryFromStorage() {
  const m = messagesEl()
  m.innerHTML = ''
  if (history.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.id = 'empty'
    empty.textContent = 'Log in (bottom-right) and set your LLM key in settings to start.'
    m.appendChild(empty)
    return
  }
  for (const entry of history) {
    if (entry.role === 'user') {
      if (typeof entry.content === 'string') renderUser(entry.content)
      else {
        for (const block of entry.content) {
          if (block.type === 'tool_result') {
            renderToolResult(block.tool_use_id, typeof block.content === 'string' ? block.content : JSON.stringify(block.content), !!block.is_error)
          }
        }
      }
    } else if (entry.role === 'assistant') {
      if (typeof entry.content === 'string') renderAssistantText(entry.content)
      else {
        for (const block of entry.content) {
          if (block.type === 'text') renderAssistantText(block.text)
          else if (block.type === 'tool_use') renderToolCall(block.name, block.input)
        }
      }
    }
  }
}

function scrollToBottom() {
  const m = messagesEl()
  m.scrollTop = m.scrollHeight
}

function escapeHtml(s) {
  if (typeof s !== 'string') s = String(s)
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function setStatus(text, cls = '') {
  const el = document.getElementById('status')
  el.textContent = text
  el.className = 'status' + (cls ? ' ' + cls : '')
}

function inputEnabled(yes) {
  document.getElementById('input').disabled = !yes
  document.getElementById('btn-send').disabled = !yes
}

function renderPersonaCard() {
  const el = document.getElementById('persona')
  const link = document.getElementById('edit-skill')
  if (podSkill) {
    const truncated = podSkill.length > 400 ? podSkill.slice(0, 400) + '…' : podSkill
    el.textContent = truncated
    link.hidden = false
    link.href = `${podUrl().replace(/\/$/, '')}/SKILL.md`
  } else {
    el.textContent = 'No SKILL.md found on this pod. Charlie will run with no system prompt.'
    link.hidden = true
  }
}

function renderToolsCard() {
  const el = document.getElementById('tools')
  if (!cfg.enableTools) {
    el.textContent = 'disabled'
    return
  }
  if (tools.length === 0) {
    el.textContent = 'no MCP tools available — pod may not have --mcp enabled'
    return
  }
  el.innerHTML = ''
  for (const t of tools) {
    const div = document.createElement('div')
    div.className = 'tool-line'
    div.textContent = t.name
    div.title = t.description
    el.appendChild(div)
  }
}

function renderIdentity() {
  const pill = document.getElementById('topbar-id')
  const id = window.xlogin?.id
  if (id) {
    let label
    if (id.startsWith('http')) {
      try { label = new URL(id).host } catch { label = id }
    } else if (id.length > 16) {
      label = id.slice(0, 8) + '…' + id.slice(-4)
    } else label = id
    pill.textContent = label
    pill.hidden = false
  } else {
    pill.hidden = true
  }
}

function watchLogin() {
  let last = window.xlogin?.id
  setInterval(async () => {
    const now = window.xlogin?.id
    if (now !== last) {
      last = now
      renderIdentity()
      if (now) {
        await loadSkill()
        await loadMcpTools()
        renderPersonaCard()
        renderToolsCard()
      }
    }
  }, 500)
}

// --- modal ---

function openSettings() {
  document.getElementById('cfg-key').value = cfg.apiKey || ''
  document.getElementById('cfg-model').value = cfg.model
  document.getElementById('cfg-pod').value = cfg.podUrl
  document.getElementById('cfg-tools').checked = cfg.enableTools
  document.getElementById('modal-settings').hidden = false
}
function closeSettings() {
  document.getElementById('modal-settings').hidden = true
}
async function saveSettings() {
  cfg.apiKey = document.getElementById('cfg-key').value.trim()
  cfg.model = document.getElementById('cfg-model').value
  cfg.podUrl = document.getElementById('cfg-pod').value.trim().replace(/\/$/, '')
  cfg.enableTools = document.getElementById('cfg-tools').checked
  saveConfig()
  closeSettings()
  await loadSkill()
  await loadMcpTools()
  renderPersonaCard()
  renderToolsCard()
  inputEnabled(!!cfg.apiKey)
}

// --- buttons ---

function bindButtons() {
  document.getElementById('btn-settings').addEventListener('click', openSettings)
  document.getElementById('btn-cancel').addEventListener('click', closeSettings)
  document.getElementById('btn-save').addEventListener('click', saveSettings)

  document.getElementById('btn-new').addEventListener('click', () => {
    if (!confirm('Start a new chat? Current conversation will be saved to history but cleared from view.')) return
    history.length = 0
    saveHistory()
    renderHistoryFromStorage()
  })

  document.getElementById('btn-clear').addEventListener('click', () => {
    if (!confirm('Clear all conversation history? This cannot be undone.')) return
    history.length = 0
    saveHistory()
    renderHistoryFromStorage()
  })

  document.getElementById('composer').addEventListener('submit', async (e) => {
    e.preventDefault()
    const inp = document.getElementById('input')
    const text = inp.value.trim()
    if (!text) return
    inp.value = ''
    renderUser(text)
    await sendMessage(text)
  })

  // Submit on Cmd/Ctrl+Enter
  document.getElementById('input').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      document.getElementById('composer').dispatchEvent(new Event('submit'))
    }
  })
}

// --- init ---

async function init() {
  bindButtons()
  renderIdentity()
  watchLogin()
  renderHistoryFromStorage()
  await loadSkill()
  await loadMcpTools()
  renderPersonaCard()
  renderToolsCard()
  inputEnabled(!!cfg.apiKey)
  if (!cfg.apiKey) {
    setStatus('configure key in settings')
  } else {
    setStatus('idle')
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init)
} else {
  init()
}
