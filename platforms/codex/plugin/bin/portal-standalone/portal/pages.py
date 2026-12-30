"""Home and error pages for the portal. Every value goes through html.escape."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import html
from urllib.parse import quote

from portal import access

_TAIPEI = timezone(timedelta(hours=8))

_ERROR_TEXT = {
    400: "請求格式錯誤。",
    403: "沒有權限。",
    404: "找不到這個項目。",
    408: "請求逾時。",
    410: "這個項目已經撤回或到期。",
    411: "請帶上內容長度。",
    413: "內容太大。",
    421: "這個主機名稱不對。",
    500: "伺服器錯誤。",
}

_STYLE = (
    "body{font-family:\"Noto Sans TC\",\"PingFang TC\",\"Microsoft JhengHei\",sans-serif;"
    "margin:1em;max-width:40em;line-height:1.6}"
    "h1{font-size:1.4em}h2{font-size:1.1em;margin-top:1.5em}"
    "form{margin:.6em 0}textarea,input[type=text]{width:100%;box-sizing:border-box}"
    "button{margin-top:.4em}"
    # shared palette and dark scheme from the share-panel draft
    ":root{--bg:#f4f5f7;--card:#fff;--ink:#1c2230;--sub:#5b6475;--line:#dde1e8;"
    "--accent:#1f5fd0;--soft:#eef0f4;--sel:#eef4ff;--onaccent:#fff;--danger:#b3261e;"
    "color-scheme:light}"
    "@media (prefers-color-scheme:dark){:root:not([data-theme=\"light\"]){"
    "--bg:#12151c;--card:#1b1f29;--ink:#e6e9f0;--sub:#a3acbd;--line:#333a48;"
    "--accent:#7aa7ff;--soft:#2a303c;--sel:#22304d;--onaccent:#0d1526;--danger:#ff9d94;"
    "color-scheme:dark}}"
    ":root[data-theme=\"dark\"]{--bg:#12151c;--card:#1b1f29;--ink:#e6e9f0;--sub:#a3acbd;"
    "--line:#333a48;--accent:#7aa7ff;--soft:#2a303c;--sel:#22304d;--onaccent:#0d1526;"
    "--danger:#ff9d94;color-scheme:dark}"
    # showcase page layout: content column plus a fixed 360px right panel
    "body.wide{max-width:none;margin:0 auto;padding:20px 16px 48px;"
    "background:var(--bg);color:var(--ink)}"
    ".grid{max-width:1580px;margin:0 auto;display:grid;"
    "grid-template-columns:minmax(0,1200px) 360px;gap:20px;align-items:start}"
    "@media (max-width:1200px){.grid{grid-template-columns:minmax(0,1fr);"
    "max-width:1000px}}"
    ".card{background:var(--card);border:1px solid var(--line);border-radius:12px;"
    "padding:20px 24px}"
    ".meta{color:var(--sub);font-size:14px;margin:0 0 12px}"
    ".frame{width:100%;min-height:600px;border:0;display:block;background:var(--card)}"
    # visibility radios styled like the draft's option cards
    ".lv{position:absolute;opacity:0;pointer-events:none}"
    ".opt{display:block;border:2px solid var(--line);border-radius:10px;padding:8px 14px;"
    "margin:8px 0;cursor:pointer;background:var(--card)}"
    ".opt b{display:block}"
    ".opt span{color:var(--sub);font-size:16px}"
    ".pane{display:none;border-top:1px solid var(--line);margin-top:14px;padding-top:12px}"
    "#lv-p:checked~.opt-p,#lv-w:checked~.opt-w,#lv-a:checked~.opt-a"
    "{border-color:var(--accent);background:var(--sel)}"
    "#lv-w:checked~.pane-w{display:block}"
    # one-person-per-line reader rows
    ".rows{list-style:none;margin:8px 0 0;padding:0}"
    ".row{display:flex;justify-content:space-between;align-items:center;gap:10px;"
    "border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:8px 0;"
    "background:var(--card)}"
    ".row .who{overflow-wrap:anywhere}"
    ".row .state{color:var(--sub);font-size:14px;white-space:nowrap;margin-left:8px}"
    ".row .state.err{color:#ff9d9d}"
    ".add{display:flex;gap:8px;margin:10px 0 0}"
    ".add input[type=text]{flex:1;min-width:0;background:var(--card);color:var(--ink);"
    "border:1px solid var(--line);border-radius:8px;padding:10px 12px;font:inherit;"
    "box-sizing:border-box}"
    # card-matched controls
    ".panel button{background:var(--accent);color:var(--onaccent);border:1px solid var(--accent);"
    "border-radius:8px;padding:10px 18px;margin-top:12px;font:inherit;cursor:pointer}"
    ".panel button.danger{background:var(--card);color:var(--danger);"
    "border:1px solid var(--danger)}"
    ".ditem{padding:14px 16px;margin:0 0 12px}"
    ".ditem h2{margin:0 0 6px;font-size:1.05em}"
    ".ditem h2 a{color:var(--ink);text-decoration:none}"
    ".ditem h2 a:hover{text-decoration:underline}"
    ".panel .rm,.panel #add-btn{background:var(--card);color:var(--ink);"
    "border:1px solid var(--line);margin-top:0;padding:8px 14px;min-width:56px;"
    "white-space:nowrap}"
    ".saved{color:var(--sub);font-size:15px;margin:10px 0 0}"
    "@media (max-width:1200px){.panel button,.panel .rm,.panel #add-btn{min-height:44px}"
    ".panel #add-btn{flex:1}}"
    # home pages: the shelf as cards, three across on desktop, one on mobile
    ".home{max-width:1200px;margin:0 auto}"
    "table.bound{border-collapse:collapse;width:100%;margin:8px 0 16px}"
    "table.bound th,table.bound td{border:1px solid var(--line);padding:8px 12px;"
    "text-align:left;vertical-align:middle;background:var(--card)}"
    "table.bound th{color:var(--sub);font-weight:normal}"
    "table.bound form.inline{margin:0}"
    ".home h1{font-size:1.6em;margin:0 0 .8em}"
    ".shelf{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin:0 0 8px}"
    "@media (max-width:900px){.shelf{grid-template-columns:1fr}}"
    ".scard{padding:0;overflow:hidden;display:flex;flex-direction:column}"
    ".scard-link{display:flex;flex-direction:column;color:inherit;text-decoration:none}"
    ".scard-link:hover h3{text-decoration:underline}"
    ".scard h3{margin:12px 16px 6px;font-size:1.05em}"
    ".scard .desc{color:var(--sub);margin:0 16px 10px;font-size:14px}"
    ".scard .by{color:var(--sub);font-size:13px;margin:auto 16px 14px;padding-top:6px}"
    ".lan-badge{margin:0 16px 14px;font-size:13px;color:var(--sub)}"
    ".thumb{width:100%;aspect-ratio:16/9;object-fit:cover;display:block;background:var(--soft)}"
    ".thumb-empty{display:flex;align-items:center;justify-content:center;"
    "aspect-ratio:16/9;background:linear-gradient(135deg,var(--accent),var(--soft));"
    "color:var(--onaccent);font-size:2.4em;font-weight:600}"
    ".item{border-bottom:1px solid var(--line);padding:12px 0}"
    ".banner{display:flex;justify-content:space-between;align-items:center;gap:12px;"
    "background:var(--sel);border:1px solid var(--line);border-radius:10px;"
    "padding:10px 16px;margin:0 0 16px}"
    ".banner a{background:var(--accent);color:var(--onaccent);border-radius:8px;"
    "padding:8px 16px;text-decoration:none;white-space:nowrap}"
    ".back{margin:0 0 12px}"
)


def _esc(value) -> str:
    return html.escape("" if value is None else str(value), quote=True)


def _page(title: str, body: str, wide: bool = False) -> bytes:
    cls = ' class="wide"' if wide else ""
    return (
        "<!DOCTYPE html>\n"
        '<html lang="zh-Hant"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{_esc(title)}</title>"
        f"<style>{_STYLE}</style>"
        f"</head><body{cls}>{body}</body></html>\n"
    ).encode("utf-8")


def _taipei_date(ts) -> str:
    return datetime.fromtimestamp(ts, _TAIPEI).strftime("%Y-%m-%d")


def _taipei_seen(ts) -> str:
    return datetime.fromtimestamp(ts, _TAIPEI).strftime("%Y-%m-%d %H:%M")


def pending_page(username, email) -> bytes:
    """Waiting page: only the account's own username and e-mail."""
    parts = ["<h1>帳號等操作員同意</h1>", "<p>操作員同意後，才能看到文件。</p>"]
    if username is not None:
        parts.append(f"<p>帳號：{_esc(username)}</p>")
    if email is not None:
        parts.append(f"<p>電子郵件：{_esc(email)}</p>")
    return _page("帳號等操作員同意", "".join(parts))


def _item_summary(item) -> str:
    return (
        f"<p>分享：{_esc(item['owner'])}</p>"
        f"<p>到期：{_esc(_taipei_date(item['expires_at']))}</p>"
    )


def _is_showcase(item) -> bool:
    return item.get("kind", "doc") == "showcase"


def _card_thumb(item, content_origin) -> str:
    """First SHOWCASE.json image from the content origin, else a colour block.

    A failed image falls back to the colour block (letter tile) instead of
    showing a broken-image icon."""
    first = str(item.get("title") or "成果")[:1]
    images = item.get("images") or []
    if images and content_origin:
        rel = "/".join(
            html.escape(quote(part, safe=""), quote=True)
            for part in str(images[0]).split("/")
        )
        return (
            f'<img class="thumb" src="{_esc(content_origin)}/{_esc(item["id"])}/{rel}"'
            f' alt="" loading="lazy" data-first="{_esc(first)}"'
            ' onerror="var d=document.createElement(\'div\');'
            'd.className=\'thumb-empty\';d.setAttribute(\'aria-hidden\',\'true\');'
            'd.textContent=this.dataset.first;this.replaceWith(d)">'
        )
    return f'<div class="thumb-empty" aria-hidden="true">{_esc(first)}</div>'


def _showcase_section(items, content_origin="") -> str:
    """The shelf: one card per showcase item, newest first; nothing without items.

    Card: thumbnail (or colour block), title, first log line, seat and update
    date. The seat comes from SHOWCASE.json when the seat published one; older
    items fall back to the registry owner and creation date."""
    showcases = sorted(
        (item for item in items if _is_showcase(item)),
        key=lambda item: item["created_at"], reverse=True,
    )
    if not showcases:
        return ""
    parts = ['<div class="shelf">']
    for item in showcases:
        parts.append(
            f'<article class="card scard"><a class="scard-link" href="/open/{_esc(item["id"])}">'
            + _card_thumb(item, content_origin)
            + f'<h3>{_esc(item["title"])}</h3>'
        )
        if item.get("description"):
            parts.append(f'<p class="desc">{_esc(item["description"])}</p>')
        seat = item.get("seat") or item["owner"]
        updated = item.get("updated_at") or item["created_at"]
        parts.append(
            f'<p class="by">{_esc(seat)} ・ 更新 {_esc(_taipei_date(updated))}</p>'
        )
        if item.get("lan_only"):
            parts.append('<p class="lan-badge">要在公司網路</p>')
        parts.append("</a></article>")
    parts.append("</div>")
    return "".join(parts)


def reader_page(items, content_origin="") -> bytes:
    """Visible items only: shelf cards, then title, owner, expiry date, link."""
    shelf = _showcase_section(items, content_origin)
    docs = [item for item in items if not _is_showcase(item)]
    parts = ['<div class="home">', "<h1>成果書架</h1>", shelf]
    if not docs:
        if not shelf:
            parts.append("<p>目前沒有可以看的文件。</p>")
    if docs:
        parts.append("<h2>文件</h2>")
    for item in docs:
        parts.append(
            '<article class="card ditem">'
            f'<h2><a href="/open/{_esc(item["id"])}">{_esc(item["title"])}</a></h2>'
            + _item_summary(item)
            + "</article>"
        )
    parts.append("</div>")
    return _page("portal", "".join(parts), wide=True)


_VISIBILITY_OPTIONS = (
    ("private", "lv-p", "私密", "只有你"),
    ("allowlist", "lv-w", "白名單", "名單上的人，要登入"),
    ("login", "lv-a", "全部登入者", "你同意過的帳號都看得到"),
)

_SAVED_DESC = {
    "private": "只有你",
    "allowlist": "名單上的人",
    "login": "你同意過的帳號",
}


def _reader_label(reader) -> str:
    if reader == "group:members":
        return "所有內部成員（group:members）"
    return reader


def _reader_status(reader, people):
    """The operator-facing state of one whitelist value; empty when it grants today."""
    if reader.startswith("group:"):
        return ""
    if any(record.get("bound_to") == reader for record in people.values()
           if record.get("state") == "bound"):
        # an explicit bind grants today no matter how many accounts also
        # match the value, so it carries no state label at all
        return ""
    matches = access.identity_matches(people, reader)
    if len(matches) >= 2:
        # two or more accounts match one value: nobody gets it, say so
        return f"對應 {len(matches)} 個帳號，不生效"
    if len(matches) == 1 and matches[0][1].get("state") == "bound":
        return ""
    if matches:
        return "已登入未同意"
    return "尚未登入"


def _readers_rows(readers, people) -> str:
    """One person per line: value, its state, and a remove button; add-person input below.

    The hidden readers-value input is prefilled server-side so a save without
    JavaScript resubmits the current list unchanged; the page script keeps it
    in sync with the visible rows."""
    parts = ['<ul class="rows" id="readers-rows">']
    for reader in readers:
        status = _reader_status(reader, people)
        state = (f'<span class="state{" err" if status.startswith("對應") else ""}">'
                 f"{_esc(status)}</span>") if status else ""
        parts.append(
            f'<li class="row" data-v="{_esc(reader)}">'
            f'<span class="who">{_esc(_reader_label(reader))}{state}</span>'
            '<button type="button" class="rm">移除</button></li>'
        )
    parts.append("</ul>")
    parts.append(
        '<p class="add"><input type="text" id="add-reader" '
        'placeholder="加人：GitLab 帳號或電子郵件" autocomplete="off">'
        '<button type="button" id="add-btn">加人</button></p>'
    )
    return "".join(parts)


def _share_panel(item, saved=None, people=None) -> str:
    """Operator-only panel: level and readers saved by one button.

    Posts to /action/showcase_visibility, which applies both in one registry
    mutation (set_showcase_share); the page re-renders with the saved echo."""
    current = item.get("visibility", "login")
    prefill = " ".join(item["readers"])
    parts = [
        '<aside class="card panel">',
        '<h2 style="margin-top:0">分享面板 <span class="small">只有你看得到這一欄</span></h2>',
        '<div class="levels">',
    ]
    for value, ident, title, sub in _VISIBILITY_OPTIONS:
        checked = " checked" if value == current else ""
        parts.append(
            f'<input class="lv" type="radio" name="visibility" id="{ident}" '
            f'value="{value}" form="showcase-vis"{checked}>'
        )
    for _, ident, title, sub in _VISIBILITY_OPTIONS:
        parts.append(
            f'<label class="opt {ident.replace("lv-", "opt-")}" for="{ident}">'
            f"<b>{_esc(title)}</b><span>{_esc(sub)}</span></label>"
        )
    parts.append('<div class="pane pane-w"><b>名單</b>'
                 + _readers_rows(item["readers"], people or {}) + "</div>")
    parts.append("</div>")
    parts.append(
        '<form id="showcase-vis" method="post" action="/action/showcase_visibility">'
        f'<input type="hidden" name="id" value="{_esc(item["id"])}">'
        f'<input type="hidden" name="readers" id="readers-value" value="{_esc(prefill)}">'
        '<button type="submit">儲存</button></form>'
    )
    # Echo only when the parameter matches what is actually stored: the save
    # flow redirects to ?saved=<the value just stored>, so a genuine save
    # always matches, while a hand-edited ?saved=<other> of a different level
    # must not claim a save that did not happen.
    if saved in _SAVED_DESC and saved == item.get("visibility", "login"):
        extra = f"（{len(item['readers'])} 人）" if saved == "allowlist" else ""
        parts.append(
            f'<p class="saved" role="status">已儲存，現在誰看得到：'
            f"{_esc(_SAVED_DESC[saved])}{extra}</p>"
        )
    parts.append("</aside>")
    return "".join(parts)


# Pure: the iframe height for one message. The frame trusts only messages
# from its own contentWindow (another window's message keeps the current
# height); a numeric height is clamped to 200-20000px, anything else is
# ignored. Tested in node against this exact text (test_portal_pages).
_FRAME_HEIGHT_JS = r"""
function frameHeightFor(source, data, frameWin, currentPx) {
  if (source !== frameWin) { return currentPx; }
  var h = data && data.h;
  if (typeof h !== "number" || !isFinite(h)) { return currentPx; }
  return Math.min(20000, Math.max(200, Math.round(h)));
}
"""

# Runs for every viewer: the iframe grows to the height its content reports
# (the publish tool adds the reporting snippet; a page without it keeps the
# 1600px fallback). The reader-row part touches elements only the operator
# panel has, so it is a no-op for everyone else.
_SHOWCASE_SCRIPT = r"""
<script>
(function(){
""" + _FRAME_HEIGHT_JS + r"""
  var f=document.querySelector('iframe.frame');
  if(f){
    var hpx=1600;
    f.style.height=hpx+'px';
    window.addEventListener('message',function(e){
      hpx=frameHeightFor(e.source,e.data,f.contentWindow,hpx);
      f.style.height=hpx+'px';
    });
  }
  var rows=document.getElementById('readers-rows');
  var val=document.getElementById('readers-value');
  if(rows&&val){
    function sync(){
      val.value=Array.prototype.map.call(rows.children,function(li){return li.dataset.v;}).join(' ');
    }
    rows.addEventListener('click',function(e){
      if(!e.target.classList.contains('rm'))return;
      e.target.closest('li').remove();sync();
    });
    var addBtn=document.getElementById('add-btn');
    var addInput=document.getElementById('add-reader');
    if(addBtn&&addInput){
      addBtn.addEventListener('click',function(){
        var v=addInput.value.trim().toLowerCase();
        if(!v)return;
        var li=document.createElement('li');
        li.className='row';li.dataset.v=v;
        li.innerHTML='<span class="who"></span><button type="button" class="rm">移除</button>';
        li.querySelector('.who').textContent=v;
        rows.appendChild(li);addInput.value='';sync();
      });
    }
    sync();
  }
})();
</script>
"""


def showcase_page(item, src, is_operator, saved=None, people=None) -> bytes:
    """Showcase item page: one small meta line, the seat's content full-width
    in a sandboxed iframe, and for operators the share panel on the right.

    The page has no title of its own: the content page carries the one title.
    The iframe grows to the height its content reports (postMessage); a seat
    page without the snippet keeps the 1600px fallback."""
    seat = item.get("seat") or item["owner"]
    updated = item.get("updated_at") or item["created_at"]
    panel = _share_panel(item, saved, people or {}) if is_operator else ""
    body = (
        f'<div class="meta">分享席位：{_esc(seat)} ・ '
        f"最後更新 {_esc(_taipei_date(updated))}</div>"
        '<div class="grid">'
        f'<main class="content"><iframe class="frame" src="{_esc(src)}" '
        f'title="{_esc(item["title"])}" sandbox="allow-scripts"></iframe></main>'
        + panel
        + "</div>"
        + _SHOWCASE_SCRIPT
    )
    return _page("文件", body, wide=True)


def _readers_form(item, readers) -> str:
    prefill = "\n".join(readers)
    return (
        '<form method="post" action="/action/readers">'
        f'<input type="hidden" name="id" value="{_esc(item["id"])}">'
        f'<textarea name="readers">{_esc(prefill)}</textarea>'
        '<button type="submit">更新讀者</button></form>'
    )


def _suggested_form(item, readers, suggested) -> str:
    combined = list(readers)
    if suggested.lower() not in {r.lower() for r in readers}:
        combined.append(suggested)
    prefill = " ".join(combined)
    return (
        '<form method="post" action="/action/readers">'
        f'<input type="hidden" name="id" value="{_esc(item["id"])}">'
        f'<input type="hidden" name="readers" value="{_esc(prefill)}">'
        f"<button type=\"submit\">同意 {_esc(suggested)}</button></form>"
    )


_LEVEL_LABELS = {"link": "只有名單上的人", "lan": "所有內部成員"}


def _level_form(item) -> str:
    current = item["level"]
    options = "".join(
        f'<option value="{level}"{" selected" if level == current else ""}>'
        f"{_esc(_LEVEL_LABELS[level])}</option>"
        for level in ("link", "lan")
    )
    return (
        '<form method="post" action="/action/level">'
        f'<input type="hidden" name="id" value="{_esc(item["id"])}">'
        f'<label>誰能看<select name="level">{options}</select></label>'
        '<button type="submit">改等級</button></form>'
    )


def _revoke_form(item) -> str:
    return (
        '<form method="post" action="/action/revoke">'
        f'<input type="hidden" name="id" value="{_esc(item["id"])}">'
        '<button type="submit" class="danger">撤回</button></form>'
    )


def _operator_doc_entry(item) -> str:
    """Home entry for one doc: a link only. All controls live in the share
    panel on /open/<id>; the home page carries no forms for files."""
    return (
        '<article class="card ditem">'
        f'<h2><a href="/open/{_esc(item["id"])}">{_esc(item["title"])}</a></h2>'
        + _item_summary(item)
        + f"<p>讀者：{_esc(', '.join(item['readers'])) if item['readers'] else '尚無'}</p>"
        "</article>"
    )


def _doc_panel(item) -> str:
    """Operator-only share panel for a doc: suggested readers, reader list,
    level and revoke. Posts to the same /action/* endpoints as before."""
    readers = item["readers"]
    parts = [
        '<aside class="card panel">',
        '<h2 style="margin-top:0">分享面板 <span class="small">只有你看得到這一欄</span></h2>',
    ]
    if item["suggested"]:
        reader_keys = {r.lower() for r in readers}
        fresh = [s for s in item["suggested"] if s.lower() not in reader_keys]
        if fresh:
            parts.append("<p>建議讀者：</p>")
            for suggested in fresh:
                parts.append(_suggested_form(item, readers, suggested))
    parts.append("<p>讀者名單</p>")
    parts.append(_readers_form(item, readers))
    parts.append(_level_form(item))
    parts.append(_revoke_form(item))
    parts.append("</aside>")
    return "".join(parts)


def doc_page(item, src) -> bytes:
    """Doc item page for operators: the content framed from the content
    origin, with the share panel on the right. Non-operators never reach
    here: web._open redirects them to the content host directly."""
    body = (
        f'<div class="meta">分享席位：{_esc(item["owner"])} ・ '
        f"最後更新 {_esc(_taipei_date(item['created_at']))}</div>"
        '<div class="grid">'
        f'<main class="content"><iframe class="frame" src="{_esc(src)}" '
        f'title="{_esc(item["title"])}" sandbox="allow-scripts"></iframe></main>'
        + _doc_panel(item)
        + "</div>"
    )
    return _page("文件", body, wide=True)


def _gone_item(item, now) -> str:
    parts = [
        '<section class="item">',
        f"<h2>{_esc(item['title'])}</h2>",
        _item_summary(item),
    ]
    if item["revoked_at"] is not None and now < item["expires_at"]:
        by = "操作員" if item.get("revoked_by", "operator") == "operator" else "分享席位"
        parts.append(f"<p>已由{by}撤回</p>")
        parts.append(
            '<form method="post" action="/action/restore">'
            f'<input type="hidden" name="id" value="{_esc(item["id"])}">'
            '<button type="submit">恢復</button></form>'
        )
    parts.append("</section>")
    return "".join(parts)


def _pending_people(people, operators):
    """Pending people, oldest first; operators are never their own pending."""
    return sorted(
        (
            (key, person)
            for key, person in people.items()
            if person["state"] == "pending" and key not in operators
        ),
        key=lambda kv: kv[1]["first_seen"],
    )


def _pending_banner(people, operators) -> str:
    """One line on the home page when someone waits; the bind forms live on
    /pending. Nothing at all when nobody waits."""
    pending = _pending_people(people, operators)
    if not pending:
        return ""
    return (
        f'<div class="banner"><span>等同意的新帳號：{len(pending)} 人</span>'
        '<a href="/pending">處理</a></div>'
    )


def _pending_people_section(people, operators) -> str:
    parts = []
    for key, person in _pending_people(people, operators):
        provider, _, _ = key.partition(":")
        parts.append(
            '<section class="person">'
            f"<p>來源：{_esc(provider)}</p>"
            f"<p>帳號：{_esc(person['seen_username'])}</p>"
            f"<p>電子郵件：{_esc(person['seen_email'] or '沒有收到，此信箱未驗證')}</p>"
            f"<p>第一次看到：{_esc(_taipei_seen(person['first_seen']))}</p>"
            '<form method="post" action="/action/bind">'
            f'<input type="hidden" name="person" value="{_esc(key)}">'
            # not prefilled: this value decides what the person may read. auth sends the
            # e-mail only when the provider calls it confirmed, and a GitLab admin can
            # confirm an address its owner never answered from
            "<label>這個人的信箱（請自己核對後輸入，它決定能看哪些文件）"
            '<input type="text" name="bound_to" autocomplete="off" required></label>'
            '<button type="submit">同意</button></form>'
            "</section>"
        )
    return "".join(parts)


def pending_detail_page(data, operators=()) -> bytes:
    """Operator-only page for pending people: one bind form per person."""
    operators = set(operators)
    parts = ['<div class="home">', "<h1>等同意的新帳號</h1>"]
    parts.append('<p class="back"><a href="/">回首頁</a></p>')
    parts.append(_pending_people_section(data["people"], operators))
    if not _pending_people(data["people"], operators):
        parts.append("<p>沒有等同意的新帳號。</p>")
    parts.append(_bound_table(data["people"], operators))
    parts.append("</div>")
    return _page("等同意的新帳號", "".join(parts), wide=True)


def _bound_table(people, operators) -> str:
    """Bound (already approved) accounts as a one-row-per-person table:
    username, provider, e-mail and an unbind button. Shown on /pending,
    not on the home page, so the shelf keeps its space."""
    bound = [
        (key, person)
        for key, person in people.items()
        if person["state"] == "bound" and key not in operators
    ]
    if not bound:
        return ""
    parts = ["<h2>已同意的帳號</h2>", '<table class="bound"><thead><tr>'
             "<th>帳號</th><th>來源</th><th>信箱</th><th></th></tr></thead><tbody>"]
    for key, person in sorted(bound, key=lambda kv: kv[1]["first_seen"]):
        provider, _, _ = key.partition(":")
        parts.append(
            "<tr>"
            f"<td>{_esc(person['seen_username'])}</td>"
            f"<td>{_esc(provider)}</td>"
            f"<td>{_esc(person['seen_email'] or '')}</td>"
            '<td><form method="post" action="/action/unbind" class="inline">'
            f'<input type="hidden" name="person" value="{_esc(key)}">'
            '<button type="submit">撤銷同意</button></form></td>'
            "</tr>"
        )
    parts.append("</tbody></table>")
    return "".join(parts)


def operator_page(data, now, operators=(), content_origin="") -> bytes:
    """Operator home: shelf cards on top, doc entries as links (controls live
    in each doc's share panel), a one-line pending banner, and revoked or
    expired items in a separate section without links. Bound accounts live
    on /pending, not here."""
    operators = set(operators)
    active, gone = [], []
    for item in data["items"].values():
        if item["revoked_at"] is not None or now >= item["expires_at"]:
            gone.append(item)
        else:
            active.append(item)
    active.sort(key=lambda item: item["created_at"], reverse=True)
    gone.sort(key=lambda item: item["created_at"], reverse=True)

    parts = ['<div class="home">', "<h1>成果書架</h1>", _pending_banner(data["people"], operators),
             _showcase_section(active, content_origin)]
    docs = [item for item in active if not _is_showcase(item)]
    if not docs:
        if not active:
            parts.append("<p>目前沒有可以看的文件。</p>")
    if docs:
        parts.append("<h2>文件</h2>")
    for item in docs:
        parts.append(_operator_doc_entry(item))
    if gone:
        parts.append("<h2>已撤回或到期</h2>")
        for item in gone:
            parts.append(_gone_item(item, now))
    parts.append("</div>")
    return _page("portal", "".join(parts), wide=True)


def error_page(code) -> bytes:
    """Fixed short text for the error codes serve can return."""
    try:
        text = _ERROR_TEXT[code]
    except KeyError:
        raise ValueError(f"no error page for {code!r}") from None
    return _page(f"錯誤 {code}", f"<h1>{_esc(text)}</h1>")
