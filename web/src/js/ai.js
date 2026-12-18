// "Use Arien in AI assistants" page: shows the online server address from config.js (mcpUrl) and adds copy buttons.
export function startAi() {
  const url = ((window.ARIEN_CONFIG || {}).mcpUrl || '').trim();
  document.querySelectorAll('[data-mcp-url]').forEach(el => { if (url) el.textContent = url; else el.classList.add('doc-muted'); });
  document.querySelectorAll('[data-remote-pending]').forEach(el => { el.hidden = !!url; });
  document.querySelectorAll('[data-remote-live]').forEach(el => { el.hidden = !url; });

  document.querySelectorAll('.doc pre').forEach(pre => {
    if (!url && pre.querySelector('[data-mcp-url]')) return; // no address to copy yet
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'doc-copy'; btn.textContent = 'Copy';
    btn.addEventListener('click', async () => {
      const text = pre.querySelector('code') ? pre.querySelector('code').textContent : pre.textContent;
      try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
      catch (e) { btn.textContent = 'Select and copy'; }
      setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
    });
    pre.appendChild(btn);
  });
}
