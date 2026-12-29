#!/usr/bin/env python3
"""seat-waste-daily.py — 每日席位浪費觀測（Fleet-Task: 01MAX8W9379E3BY42XWMKYMGNG）。

只用 fleet CLI 取數（不讀任何席的設定目錄、session 檔或對話內容），固定三席
（fleet--claude、fleet-glm--claude、autopilot--claude），量四項指標，超過門檻開改善單。
席址前綴不寫死在 repo（主機名是 leak-guard 的 host 類別，寫死會被 pre-commit 擋）：
依優先 --seats 給的完整席址 ＞ --seat-prefix ＞ $AUTOPILOT_SEAT_PREFIX ＞
`fleet seats --quota --json` 掃描出的前綴 ＞ 只有席名（usage 鍵末段對得上就算）。

用法：
  python3 scripts/seat-waste-daily.py [--dry-run | --live] [--fixture-dir DIR]
      [--state-dir DIR] [--seats A,B,C] [--seat-prefix PREFIX] [--ticket-to SEAT]
      [--now-ms EPOCH_MS] [--timeout SECS] [--max-tickets N]

模式：
  --dry-run（預設）  只量測、列表、印「擬開」的單，不開任何單、不送任何 fleet 寫入。
  --live             真的開單：`fleet dispatch <受派席> --size S --priority P2
                     --parent 01MAX8W9379E3BY42XWMKYMGNG
                     --dedupe-key seat-waste:<指標>:<席或 fleet> <標題>\\n\\n<內文>`
                     （正文是位置參數，不走 stdin）。
                     --live 與 --fixture-dir 互斥：fixture 重放不是 live 證據，拒絕（結束碼 2）；
                     空字串路徑仍算有給選項（is not None），一樣拒（結束碼 2），不得溜進 live。

取數來源（live）：
  * `fleet usage --seat <席址> --json`，不成功再試 `fleet usage --account all --seat <席址> --json`
    （兩型都照 task 文字與 references/lookup-commands.json；本機沒有 fleet 可跑 --help 確認，
    故執行期兩型都試，都失敗算該來源讀不到）。
  * `fleet seats --quota --json`（先取：席址沒釘住時，席址前綴由這份回傳掃描出來；
    指標 2 的空路以 children_active／children_running 皆 0 判定）
  * `fleet tasks --json`
  fleet 程式：AUTOPILOT_FLEET_BIN 覆寫，否則 `fleet`（repo 既有慣例）。每次呼叫有逾時
  （--timeout，預設 12 秒；五個來源最壞 60 秒，一輪跑一次在一分鐘內）。

取數來源（fixture，僅測試）：
  --fixture-dir DIR  讀 DIR 下所有 *.json（依檔名排序），每個檔是一份快照文件：
      {"tasks": [...], "seats": [...], "usage": {"<席址或席名>": <usage _payload>}}
    多檔合併：tasks/seats 先把受支援的 row wrapper 正規化（{"rows": [...]} 等 dict 取
    該 list），再依識別欄位（task_id／席名）後檔蓋前檔，usage 以席鍵後檔蓋前檔；
    wrapper 正規化不得讓先前的 list 形吞掉後續 snapshot 的記錄。
    識別欄位只用 scalar（字串／數值）當 key：識別碼是 object／array 時改試其他候選名，
    都不可用就留該列匿名（不 crash、也不丟列）。
    快照可帶頂層 "now_ms"（epoch 毫秒）時間錨點讓重放確定（多檔不同值後檔蓋前檔）；
    時間基準优先级：--now-ms ＞ 快照錨點 ＞ 牆鐘。
    缺的來源該指標印「量不到」。fixture  driven 的 run 歷史記 provenance=fixture-file。

指標與門檻（每項超過就開一張改善單；一天最多 MAX_TICKETS_PER_DAY 張，預設 3）：
  1. 單次呼叫超過 20 萬 token 的呼叫占用量占比（門檻 >10%）：
     逐呼叫 token 總和＝explicit total 欄位（候選名逐一試到第一個有效數字為止，不停在
     第一個非空但無效的候選），全無效才用 input/output/cache_read/cache_creation 加總
     （mirror dispatch-usage-report.js 的 TOTAL_TOKEN_KEYS；supplied 的 part 任一無效
     ——含值為 null——且無有效 explicit total → 該呼叫 unreadable，不用殘缺 subtotal）；
     占比＝大呼叫 token／全部可讀 token。負 token 計數一律拒（走 unreadable
     fallback，負數不得扣掉總量讓占比破 100%）；累加用已驗證整數（浮點溢位不進來）。
     明確彙總列（帶 call_count 等計數欄位或 aggregate 標記的 session 級總量）不當單次呼叫；
     過濾後沒有個別呼叫剩下時算「量不到」。
     live 路徑改逐席讀 session jsonl 的 assistant usage 逐則量測（見
     metric1_from_session_jsonl；不 fallback 到 usage payload 混口徑）；
     fixture 路徑仍走 usage payload（metric1_for_seat）。
  2. 可開工單數對本機引擎空路數（門檻 可派單 ≥5 且 空路 ≥2，且 30 分鐘內沒有新派工）：
     可派單＝非終態、無 waiting_on、非執行中；空路＝quota 列 children_active 與
     children_running 皆為可讀整數且皆 0（欄位缺失或非整數時回落 state idle 判定）；
     引擎欄位無法判別或非雲端（cloud/remote/hosted/api/saas 字樣）者照列；
     新派工＝任一執行中單或明確忙碌（affirmative busy/running 狀態）的席
     （parent 與巢狀 lanes 列都看，含 seat activity 時間戳別名）在 30 分鐘內有可讀活動時間；
     活動時間先用 now_ms 濾掉未來時間戳再選最新 eligible，未來欄位不得遮蔽過去的證據；
     offline 等非-idle 狀態不算派工證據。判不到（無任何活動時間欄位）
     印「量不到」且不觸發（保守）。
  3. 超過兩小時沒人動的單（門檻 >2 小時）：非終態單，最新可讀活動時間距今 >2 小時。
     活動時間先用 now_ms 濾掉未來時間戳再選最新（同指標 2：未來欄位不得遮蔽過去證據）。
     可觀察性在 eligible（非終態）子集評估：eligible 全無時間戳印「量不到」，
     終態列的時間戳不撐可觀察性。
  4. 同一席短時間重複查同一件事（門檻 1 小時內同席同查詢 ≥3 次）：
     以請求席（requester 類欄位，讀不到用受派席）＋標題（小寫去空白標點）分組，
     席與標題都只收非空字串：false／物件等不算識別碼（無關的列不得併成假 repeat，
     也不得拿 'False' 當受派席開單），沒有可用識別碼的列跳過。
     建立時間排序後相鄰 3 筆跨度 ≤1 小時即觸發；試建立時間別名時跳過未來
     時間戳（時鐘偏斜不得提前湊滿視窗）。completed／terminal 單不排除
     （門檻以查詢建立時間為準）。

欄位一律候選名多試（不寫死）：讀不到的欄位印「量不到」，不印 0。

去重與回讀（照現行 waste-daily.py 同日邏輯）：
  同日已開的單（今日 history 的 opened ＋ 回讀 `fleet tasks` 裡標題帶
  「[seat-waste <日期>]」tag 的列）依標題與（指標,受派席）去重；回讀列的
  （指標,受派席）對由標題解析回填，每次排程／建立後去重集合隨時更新；已開數
  含回讀列，達每日上限就不再開；建立逾時或回應成功但無可辨識單號＝結果不明
  （單可能已建），也計入上限並停止後續建立，待 readback 對帳；結果不明建立持久化在
  日期無關的 <state-dir>/unresolved.json（跨日不遺失），下次執行不論日期先對帳：回讀見單（標題或（指標,席）對）即清除
  恢復建立，未見則擋住本次建立。受派席：指標 1／4 的 findings 帶該席；指標 2／3 是機隊級，
  沒有 --ticket-to 就不開（dry-run 印「受派席未定」）。

歷史：
  <state-dir>/history/<日期>.json（預設 state-dir＝${AUTOPILOT_HOME:-$HOME/.autopilot}/state/seat-waste-daily）
  schema seat-waste-daily/1：date、mode、provenance、now_ms、sources、metrics、findings、
  opened、unresolved、skipped_dedup、errors。dry-run 也寫（opened 為空、記 would_open）。
  互斥：<state-dir>/seat-waste-daily.lock，flock LOCK_EX|LOCK_NB，被佔就印一行跳過、結束碼 3。

結束碼：0 正常（含全「量不到」與逐單失敗有列）；1 runtime 失敗（history 寫不入、
  live 有 findings 卻全部開單失敗）；2 參數錯誤或 --live+--fixture-dir；3 鎖被佔。
不新增擋人的關卡：本腳本只鎖自己，不擋任何人的操作。Node 無涉；Python 3 stdlib only。
"""

import argparse
import fcntl
import json
import math
import os
import re
import subprocess
import sys
import time
from datetime import datetime

# --- 固定參數（task 契約；--seats／--seat-prefix／--max-tickets 可調） -------------
SEAT_NAMES = ('fleet--claude', 'fleet-glm--claude', 'autopilot--claude')
# 席址前綴不寫死在 repo：主機名是 leak-guard 的 host 類別，寫死會被 pre-commit 擋。
# 操作員預設走這個環境變數；單次用 --seats／--seat-prefix；都沒給就掃描 fleet seats。
SEAT_PREFIX_ENV = 'AUTOPILOT_SEAT_PREFIX'
BIG_CALL_TOKENS = 200_000          # 指標 1：單次呼叫超過 20 萬 token
M1_SHARE_LIMIT = 0.10              # 指標 1 門檻：占比 >10%
M2_DISPATCHABLE_MIN = 5            # 指標 2 門檻：可派單 ≥5
M2_IDLE_LANES_MIN = 2              # 指標 2 門檻：空路 ≥2
M2_RECENT_DISPATCH_SECS = 30 * 60  # 指標 2：30 分鐘內沒有新派工
M3_STALE_SECS = 2 * 3600           # 指標 3 門檻：>2 小時沒人動
M4_REPEAT_MIN = 3                  # 指標 4 門檻：同席同查詢 ≥3 次
M4_WINDOW_SECS = 3600              # 指標 4：1 小時視窗
MAX_TICKETS_PER_DAY = 3
PARENT_TASK_ID = '01MAX8W9379E3BY42XWMKYMGNG'  # seat-waste 系列父單
DEFAULT_TIMEOUT_SECS = 12

FLEET_TASKS_ARGV = ('tasks', '--json')
FLEET_SEATS_ARGV = ('seats', '--quota', '--json')
# 兩型都試：task 文字給的是第一型；lookup-commands.json 登記的是第二型。
FLEET_USAGE_ARGV_SHAPES = (
    ('usage', '--seat', '{seat}', '--json'),
    ('usage', '--account', 'all', '--seat', '{seat}', '--json'),
)

# completed／finished 也是終態：不得進可派單（指標 2）或滯單（指標 3）計數；
# 指標 4 不看這個集合，completed 單照樣計入重複查詢。
TERMINAL_STATES = frozenset((
    'done', 'completed', 'finished', 'declined', 'cancelled', 'canceled', 'closed',
    'merged', 'shipped', 'resolved', 'expired', 'delivered',
))
RUNNING_STATES = frozenset((
    'running', 'in_progress', 'in-progress', 'active', 'working', 'task_accepted',
    'assigned', 'claimed', 'dispatched', 'started',
))
IDLE_STATES = frozenset(('idle', 'free', 'available', 'empty', 'unoccupied'))
# 明確忙碌狀態：指標 2 的近期派工證據只認這些 affirmative busy/running 狀態的席；
# 非 idle 但不明確忙碌（offline、live 等連線狀態、未知狀態）不得算派工證據，
# 否則離線席的時間戳會誤報「30 分鐘內新派工」壓制指標 2。
SEAT_BUSY_STATES = RUNNING_STATES | frozenset((
    'busy', 'occupied', 'in_use', 'reserved', 'engaged', 'on_task', 'in_call',
    'processing',
))
NONLOCAL_ENGINE_HINTS = ('cloud', 'remote', 'hosted', 'api', 'saas')

# 欄位候選名（不寫死欄位；照 fleet-rows.js／convergence-readout.js 見過的實際欄位排前面）
TASK_ID_KEYS = ('task_id', 'id', 'task', 'ticket_id')
TITLE_KEYS = ('title', 'name', 'subject')
STATE_KEYS = ('state', 'status')
WAITING_KEYS = ('waiting_on', 'waiting', 'blocked_on', 'blocked_by')
ACTIVITY_KEYS = ('updated_at', 'progress_at', 'activity_at', 'observed_at',
                 'last_activity_at', 'updated', 'started_at')
ACTIVITY_MS_KEYS = ('updated_ms', 'activity_ms', 'last_activity_ms')
CREATED_KEYS = ('created_at', 'created', 'opened_at', 'creation_time', 'created_time')
REQUESTER_KEYS = ('requester', 'requester_seat', 'opened_by', 'author', 'creator',
                  'created_by', 'requester_address')
ASSIGNEE_KEYS = ('assignee', 'assignee_seat', 'assigned_to', 'seat', 'owner', 'owner_seat')
SEAT_ID_KEYS = ('seat', 'name', 'seat_id', 'address', 'seat_name', 'id')
ENGINE_KEYS = ('engine', 'runner', 'kind', 'type', 'lane_kind', 'engine_kind', 'engine_type')
SEAT_ACTIVITY_KEYS = ('activity_at', 'last_active_at', 'updated_at', 'started_at',
                      'busy_since', 'last_activity')
ROW_LIST_KEYS = ('seats', 'rows', 'items', 'entries', 'lanes')
# 'sessions' 不在候選：session 列是彙總量不是單次呼叫，當呼叫算會把 session 總量
# 當一筆大呼叫（指標 1 的占比失真）。只有 sessions 沒有逐呼叫列 → 算「量不到」。
# 列清單內明確的彙總列（帶 call_count 等計數欄位或 aggregate 標記）也另由
# is_aggregate_call_row 擋下，不進指標 1 的分子分母。
CALL_LIST_KEYS = ('calls', 'rows', 'records', 'items', 'entries',
                  'details', 'data', 'call_rows')
TOTAL_TOKEN_KEYS = ('total_tokens', 'tokens', 'token_count', 'token_total', 'totalToken')
PART_TOKEN_KEYS = ('input_tokens', 'output_tokens',
                   'cache_read_input_tokens', 'cache_creation_input_tokens')
# 彙總列標記：帶這些欄位的列是 session 級總量（彙總了 N 筆呼叫），不是單次呼叫
AGG_CALL_COUNT_KEYS = ('call_count', 'calls_count', 'n_calls', 'num_calls', 'call_total')
AGG_FLAG_KEYS = ('aggregate', 'is_aggregate', 'aggregated', 'is_summary')

UNREADABLE = '量不到'
TAG_PREFIX = '[seat-waste'


# --- 小工具 ---------------------------------------------------------------------

def fleet_bin():
    return os.environ.get('AUTOPILOT_FLEET_BIN') or 'fleet'


def one_line(text):
    return re.sub(r'\s+', ' ', str(text or '')).strip()


SESSION_ID_RE = re.compile(r'[a-f0-9-]{36}')


def encode_project_dir(cwd):
    """cwd → Claude projects 目錄編碼（非字母數字換成 `-`，與舊 waste-daily.py 同法）。

    只保證「登記的 cwd」對應的目錄；實際 cwd 與登記不同時（seats.tsv 寫的目錄
    才是行程真實工作目錄，fleet seat config show 會以 seats_table 欄提示不一致）
    編碼目錄就不含 session 檔，見 find_session_file 的全目錄掃描退路。"""
    return re.sub(r'[^a-zA-Z0-9]', '-', str(cwd or ''))


def find_session_file(config_dir, session_id, cwd=None):
    """找 `<session_id>.jsonl`：先試 cwd 編碼目錄，找不到就掃 `<config_dir>/projects`
    下所有專案目錄（實際 cwd 與登記 cwd 不一致時 session 檔在另一編碼目錄，
    2026-12-29 fleet-glm 整席「目前 session 檔不存在或不可讀」即此因）。
    找不到／session id 格式不合法／目錄不可讀 → 回 None（呼叫端印「讀不到」，
    不得回空路徑或 0 當作有資料）。"""
    if not isinstance(session_id, str) or not SESSION_ID_RE.fullmatch(session_id):
        return None
    projects = os.path.join(str(config_dir or ''), 'projects')
    if not os.path.isdir(projects):
        return None
    if cwd:
        candidate = os.path.join(projects, encode_project_dir(cwd),
                                 session_id + '.jsonl')
        if os.path.isfile(candidate) and os.access(candidate, os.R_OK):
            return candidate
    try:
        hits = sorted(os.path.join(projects, entry, session_id + '.jsonl')
                      for entry in os.listdir(projects)
                      if os.path.isdir(os.path.join(projects, entry)))
    except OSError:
        return None
    for hit in hits:
        if os.path.isfile(hit) and os.access(hit, os.R_OK):
            return hit
    return None


def session_source_status(config_dir, session_id, cwd=None):
    """(True, 路徑) 找到可讀 session 檔；(False, '讀不到') 找不到——永不回 0 或
    空字串冒充成功（舊 waste-daily.py 找不到時整席留空 decision／送 PM 清單）。"""
    found = find_session_file(config_dir, session_id, cwd)
    return (True, found) if found else (False, '讀不到')


def first_readable(row, keys):
    """回傳 (key, value)：第一個存在且非空的候選欄位；都讀不到回 (None, None)。"""
    if not isinstance(row, dict):
        return (None, None)
    for k in keys:
        if k in row and row[k] is not None:
            v = row[k]
            if isinstance(v, str):
                if v.strip() != '':
                    return (k, v)
            elif isinstance(v, (list, dict)):
                if len(v) > 0:
                    return (k, v)
            elif isinstance(v, bool):
                return (k, v)
            elif isinstance(v, (int, float)):
                return (k, v)
    return (None, None)


def as_number(value):
    """數值轉換：拒 nonfinite（inf/nan，含字串 'inf'/'nan' 與超界整數溢出）——
    那種值算讀不到（None），走既有 unknown-call 處理，不在後續運算或列印時 crash。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        try:
            n = float(value)
        except OverflowError:
            return None
        return n if math.isfinite(n) else None
    if isinstance(value, str):
        try:
            n = float(value.strip())
        except ValueError:
            return None
        return n if math.isfinite(n) else None
    return None


def ts_to_epoch_ms(value):
    """ISO 8601（Z 或 ±HH:MM）、epoch 秒、epoch 毫秒都收；讀不到回 None。
    NaN／inf（含字串 'NaN'／'inf'／'1e400'）與數值溢出（超大整數 float() 溢出）
    一律當讀不到：這類值不得溜進後續比較——NaN 的比較全 False，會無聲撐起
    「無近期派工／不滯單」的結論；溢出會直接 crash 轉換。"""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        try:
            n = float(value)
        except OverflowError:   # 超大整數（如 10**400）溢出 float
            return None
        if not math.isfinite(n) or n <= 0:
            return None
        return n * 1000.0 if n < 1e12 else n  # <1e12 當秒，否則當毫秒
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            n = float(s)
        except (ValueError, OverflowError):
            pass
        else:
            if not math.isfinite(n):   # 'NaN'／'inf'／'1e400' 等非有限字串 → 讀不到
                return None
            return ts_to_epoch_ms(n)
        iso = s.replace('Z', '+00:00')
        try:
            dt = datetime.fromisoformat(iso)
        except (ValueError, OverflowError):
            return None
        if dt.tzinfo is None:
            try:
                dt = dt.astimezone()  # 沒時區的照本機時區解（極端年份可能溢出）
            except (ValueError, OverflowError, OSError):
                return None
        try:
            secs = dt.timestamp()
        except (OverflowError, OSError, ValueError):
            return None
        if secs <= 0:
            return None
        return secs * 1000.0
    return None


def _best_activity_ms(row, extra_keys, now_ms):
    """一列的最新可讀活動時間（epoch ms）；都讀不到回 None。
    extra_keys 是該列型別另收的時間戳別名（seat activity 等）。
    now_ms 給定時先濾掉未來時間戳（>now_ms，時鐘偏斜／預填的欄位）再取最新：
    否則未來的時間戳會選上、又被「不得晚於 now」挡掉，把過去的可讀活動時間
    （如 started_at）一起遮蔽，近期派工證據無聲消失。"""
    if not isinstance(row, dict):
        return None
    limit = now_ms if isinstance(now_ms, (int, float)) and not isinstance(now_ms, bool) else None
    best = None
    for k in ACTIVITY_KEYS + ACTIVITY_MS_KEYS + tuple(extra_keys):
        if k not in row:
            continue
        ms = ts_to_epoch_ms(row[k])
        if ms is None or (limit is not None and ms > limit):
            continue   # 讀不到，或未來時間戳：不 eligible
        if best is None or ms > best:
            best = ms
    return best


def row_activity_ms(row, now_ms=None):
    """一列的最新可讀活動時間（epoch ms）；都讀不到回 None。
    now_ms 給定時濾掉未來時間戳（見 _best_activity_ms）。"""
    return _best_activity_ms(row, (), now_ms)


def seat_activity_ms(row, now_ms=None):
    """一席列的最新可讀活動時間（epoch ms）：一般活動欄位之外，另收 seat activity
    時間戳別名（SEAT_ACTIVITY_KEYS：last_active_at、busy_since、last_activity 等）。
    都讀不到回 None。now_ms 給定時濾掉未來時間戳。"""
    return _best_activity_ms(row, SEAT_ACTIVITY_KEYS, now_ms)


def state_of(row):
    """狀態字串：STATE_KEYS 候選逐一試，取第一個非空字串。非字串 state
    （false／數值／物件）不得遮蔽有效的 status——first_readable 對 state=false
    會回傳 False，舊版拿它擋掉後面的 status='busy' 候選，忙碌席被誤判無狀態
    （近期派工證據漏計、空路計數失真）。"""
    v = first_identity_str(row, STATE_KEYS)
    return v.strip().lower() if v is not None else None


def waiting_of(row):
    _, v = first_readable(row, WAITING_KEYS)
    if v is False:
        return None   # waiting=false 正規化為無 blocker，不得擋 dispatchability
    return v  # None＝讀不到／空；非 None＝有等待


def is_terminal(state):
    return state is not None and state in TERMINAL_STATES


def is_running(state):
    return state is not None and state in RUNNING_STATES


def is_dispatchable(row):
    state = state_of(row)
    if state is None or is_terminal(state) or is_running(state):
        return False
    return waiting_of(row) is None


def normalize_title(title):
    return re.sub(r'[\s\W]+', '', str(title or '').lower())


def first_identity_str(row, keys):
    """分組識別碼：第一個「非空字串」候選值；都讀不到回 None。
    席址與標題只收字串——bool（requester=false）、數值、list／dict 都不是可用的
    識別碼，收進來會讓無關的列併成同一組假 repeat，還會拿 'False' 當受派席開單。
    逐一試所有候選名：第一個候選無效不代表整個欄位讀不到。"""
    if not isinstance(row, dict):
        return None
    for k in keys:
        v = row.get(k)
        if isinstance(v, str) and v.strip() != '':
            return v
    return None


# --- fleet 呼叫與 fixture -------------------------------------------------------

def run_fleet(argv, timeout_secs):
    """回傳 (payload, None) 或 (None, 原因一行)。非零結束、壞 JSON、spawn 失敗都算讀不到。"""
    bin_path = fleet_bin()
    joined = ' '.join(argv)
    try:
        proc = subprocess.run(
            [bin_path, *argv], capture_output=True, text=True,
            timeout=timeout_secs, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        return (None, f'找不到 fleet 程式（{bin_path}）')
    except subprocess.TimeoutExpired:
        return (None, f'{joined} 逾時 {timeout_secs}s')
    except OSError as exc:
        return (None, f'{bin_path}: {one_line(exc)}')
    if proc.returncode != 0:
        detail = one_line(proc.stderr)[:160] or one_line(proc.stdout)[:160] or '無訊息'
        return (None, f'fleet {joined} 結束碼 {proc.returncode}：{detail}')
    try:
        return (json.loads(proc.stdout), None)
    except (ValueError, TypeError) as exc:
        return (None, f'fleet {joined} 輸出不是 JSON：{one_line(exc)}')


def seat_prefix_of(addr):
    """席址去掉末段席名後的剩餘部分（含尾斜線）；沒有斜線回空字串。"""
    return addr[: addr.rfind('/') + 1] if '/' in addr else ''


def scan_seat_prefix(seats_payload):
    """掃描 `fleet seats --quota --json` 的列：parent 列與巢狀 lanes 列同時看；每列的席址
    identifier 候選逐一試（'seat' 對不上就接著試 'name'…），末段席名對得上
    SEAT_NAMES 且帶前綴（qualified address），就取該席址的前綴；quota 形狀列
    用 member（末段在 SEAT_NAMES）取 courier 當前綴。主機名不寫死在
    repo，所以預設前綴 execution 時從 CLI 回傳的席址取。
    掃不到（來源讀不到、沒有對得上的席、席址沒斜線）回 None。"""
    for row in row_list(seats_payload, ROW_LIST_KEYS) or []:
        nested = row.get('lanes') if isinstance(row.get('lanes'), list) else None
        targets = [row] if nested is None else [row] + nested
        for target in targets:
            if not isinstance(target, dict):
                continue
            member = target.get('member')
            courier = target.get('courier')
            if (isinstance(member, str) and member.strip()
                    and member.strip().rsplit('/', 1)[-1] in SEAT_NAMES
                    and isinstance(courier, str) and courier.strip()):
                if courier.strip().rsplit('/', 1)[-1] in SEAT_NAMES:
                    prefix = seat_prefix_of(courier.strip())
                    if prefix:
                        return prefix
                return courier.strip()
            for key in SEAT_ID_KEYS:
                v = target.get(key)
                if not isinstance(v, str):
                    continue
                addr = v.strip()
                if not addr:
                    continue
                if addr.rsplit('/', 1)[-1] in SEAT_NAMES:
                    prefix = seat_prefix_of(addr)
                    if prefix:
                        return prefix
    return None


def resolve_seat_addrs(explicit, pinned_prefix, seats_payload):
    """席址的來源，依優先：
      1. --seats 給的完整席址（原樣用，不加前綴）
      2. 釘住的前綴（--seat-prefix ＞ $AUTOPILOT_SEAT_PREFIX）＋ SEAT_NAMES
      3. `fleet seats --quota --json` 掃描出的前綴（scan_seat_prefix）＋ SEAT_NAMES
      4. 只有席名：usage 鍵末段對得上就算（match_usage_payload）；live 讀不到就印「量不到」
    四層都不寫死主機名；第 4 層只影響指標 1，不影響指標 2／3／4。"""
    if explicit:
        return list(explicit)
    prefix = pinned_prefix or scan_seat_prefix(seats_payload)
    if prefix:
        if not prefix.endswith('/'):
            prefix += '/'
        return [prefix + name for name in SEAT_NAMES]
    return list(SEAT_NAMES)


def pinned_seat_args(args):
    """回傳 (完整席址 list or None, 釘住的前綴 or None)。--seats 優先於前綴；
    前綴依 --seat-prefix ＞ $AUTOPILOT_SEAT_PREFIX；兩個都沒給回 (None, None)——
    那就靠 fleet seats 掃描。"""
    explicit = None
    if args.seats:
        explicit = [part.strip() for part in args.seats.split(',') if part.strip()] or None
    prefix = args.seat_prefix
    if prefix is None or prefix.strip() == '':
        prefix = os.environ.get(SEAT_PREFIX_ENV)
    if prefix is not None:
        prefix = prefix.strip() or None
    return (explicit, prefix)


def read_live_sources(seat_args, timeout_secs):
    """live 取數：seats（席址沒釘住時由它掃描）＋各席 usage＋tasks。
    每來源獨立成敗，壞的不影響其他。回傳另帶解析後的 seat_addrs。"""
    explicit, pinned_prefix = seat_args
    seats, seats_why = run_fleet(FLEET_SEATS_ARGV, timeout_secs)
    seat_addrs = resolve_seat_addrs(explicit, pinned_prefix, seats)
    usage = {}
    usage_status = {}
    for addr in seat_addrs:
        payload, why = None, None
        for shape in FLEET_USAGE_ARGV_SHAPES:
            argv = tuple(part.replace('{seat}', addr) for part in shape)
            payload, why = run_fleet(argv, timeout_secs)
            if payload is not None:
                break
        usage[addr] = payload
        usage_status[addr] = why
    tasks, tasks_why = run_fleet(FLEET_TASKS_ARGV, timeout_secs)
    return {
        'seat_addrs': seat_addrs,
        'usage': usage, 'usage_status': usage_status,
        'seats': seats, 'seats_why': seats_why,
        'tasks': tasks, 'tasks_why': tasks_why,
    }


def scalar_ident(row, id_keys):
    """一列的可-hash 識別碼：依 id_keys 順序取第一個 scalar（字串／整數／浮點）值。
    識別碼是 object／array（如 seat={"id": "lane-a"}）時不能當 dict key（TypeError），
    故往後試其他候選名；都沒有可用 scalar 時回 None，該列留匿名（不 crash、也不丟列）。
    bool 不算可用識別碼（True/False 當 key 會與 1/0 撞）。"""
    if not isinstance(row, dict):
        return None
    for k in id_keys:
        if k not in row:
            continue
        value = row[k]
        if isinstance(value, bool):
            continue
        if isinstance(value, (str, int, float)):
            return value
    return None


def section_rows_of(payload, list_keys):
    """把快照 section 的內容正規化成列清單：本體是 list 直接用；dict 則找
    候選鍵的第一個 list（受支援的 row wrapper，如 tasks.rows／seats.rows）；
    wrapper 讀不到回 None（呼叫端走 raw passthrough）。"""
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in list_keys:
            value = payload.get(key)
            if isinstance(value, list):
                return value
    return None


def merge_section(sources, section, id_keys, list_keys):
    """把各快照的 section 合成一份。先把受支援的 row wrapper 正規化（{"rows": [...]}
    等 dict 取該 list），再依識別欄位合併列（後檔蓋前檔，保留首見順序）；wrapper
    正規化不出的 section 整個 passthrough（後檔蓋前檔）。saw_list 不得丟掉後續
    snapshot 的記錄——wrapper 正規化讓後續快照的列進識別碼合併，不被先前的
    list 形吞掉。
    回傳 (payload, 原因)：任何快照都沒有這個 section 時 payload 是 None——那是「量不到」，
    不是空清單；有 list 就算空 list 也是 0 列，不是量不到。非空 list 但沒有一列可讀
    （如 [null]）同樣算「量不到」——不得 collapse 成空清單報 0。"""
    by_id = {}
    anon = []
    raw = None
    saw_rows = False
    present = False
    saw_nonempty_unreadable = False
    for snap in sources:
        if not isinstance(snap, dict) or section not in snap:
            continue
        present = True
        payload = snap.get(section)
        rows_payload = section_rows_of(payload, list_keys)
        if rows_payload is not None:
            saw_rows = True
            kept = 0
            for row in rows_payload:
                if not isinstance(row, dict):
                    continue
                kept += 1
                ident = scalar_ident(row, id_keys)
                if ident is None:
                    anon.append(row)   # 識別碼讀不到或不可 hash → 留匿名，不 crash
                else:
                    by_id[ident] = row
            if rows_payload and kept == 0:
                saw_nonempty_unreadable = True
        else:
            raw = payload
    if not present:
        return (None, f'fixture 快照無 {section} 段')
    if saw_rows:
        merged = list(by_id.values()) + anon
        if not merged and saw_nonempty_unreadable:
            return (None, f'fixture 快照 {section} 段非空但無可讀記錄')
        return (merged, None)
    if raw is not None:
        return (raw, None)
    return (None, f'fixture 快照 {section} 段內容讀不到')


def merge_snapshots(sources):
    """把多份 fixture 快照合併成一份：tasks/seats 走 merge_section，usage 依席鍵後檔蓋前檔。
    快照可帶頂層 "now_ms"（epoch 毫秒）當時間錨點：後檔蓋前檔，非數值忽略。
    回傳與 read_live_sources 同構的 dict，另帶 now_ms_anchor。"""
    tasks, tasks_why = merge_section(sources, 'tasks', TASK_ID_KEYS, TASK_LIST_KEYS)
    seats, seats_why = merge_section(sources, 'seats', SEAT_ID_KEYS, ROW_LIST_KEYS)
    usage = {}
    anchor = None
    for snap in sources:
        if not isinstance(snap, dict):
            continue
        value = snap.get('now_ms')
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            anchor = float(value)
        payload = snap.get('usage')
        if isinstance(payload, dict):
            for seat_key, seat_payload in payload.items():
                usage[seat_key] = seat_payload
    return {
        'usage': usage,
        'usage_status': {},
        'seats': seats,
        'seats_why': seats_why,
        'tasks': tasks,
        'tasks_why': tasks_why,
        'now_ms_anchor': anchor,
    }


def read_fixture_dir(fixture_dir):
    files = sorted(
        os.path.join(fixture_dir, name)
        for name in os.listdir(fixture_dir)
        if name.endswith('.json')
    )
    if not files:
        return (None, f'fixture-dir {fixture_dir} 裡沒有 *.json')
    snaps = []
    for path in files:
        try:
            with open(path, 'r', encoding='utf-8') as handle:
                snaps.append(json.load(handle))
        except (OSError, ValueError) as exc:
            return (None, f'fixture {os.path.basename(path)} 讀不到：{one_line(exc)}')
    return (merge_snapshots(snaps), None)


def match_usage_payload(usage_map, seat_addr):
    """usage 鍵可能是完整席址或席名。先 exact key 命中（鍵＝席址；裸席名查詢也收鍵＝席名）；
    suffix fallback 只限裸席名查詢、且全圖只有一個鍵末段對得上（unambiguous）——
    完整席址查詢不做 fallback，a/x 與 b/x 並存或末段撞名時寧可讀不到，payload 不串席。
    讀不到回 (None, 原因)。"""
    if not isinstance(usage_map, dict):
        return (None, 'usage 來源讀不到')
    if seat_addr in usage_map:
        return (usage_map[seat_addr], None)
    if '/' not in seat_addr:
        name = seat_addr.rsplit('/', 1)[-1]
        hits = [payload for key, payload in usage_map.items()
                if isinstance(key, str) and key.rsplit('/', 1)[-1] == name]
        if len(hits) == 1:
            return (hits[0], None)
    return (None, '無該席 usage 資料')


def row_list(payload, list_keys):
    """從 payload 抽出列清單：本體是 list 直接用；dict 則找候選鍵的第一個 list。
    非空 list 但沒有一列可讀（dict）→ 回 None（量不到），不得 collapse 成空清單；
    真空 list → 回空 list（0 列是實測）。"""
    if isinstance(payload, list):
        rows = [row for row in payload if isinstance(row, dict)]
        if payload and not rows:
            return None
        return rows
    if isinstance(payload, dict):
        for key in list_keys:
            value = payload.get(key)
            if isinstance(value, list):
                rows = [row for row in value if isinstance(row, dict)]
                if value and not rows:
                    return None
                return rows
    return None


# --- 指標 1：大呼叫占比 ----------------------------------------------------------

def is_aggregate_call_row(row):
    """一列是否明確的彙總列（session 級總量）而非單次呼叫：帶 call_count 等
    計數欄位或 aggregate 標記。彙總列不得當一筆呼叫進指標 1——否則 session
    總量被當一筆大呼叫、占比失真；過濾後沒有個別呼叫剩下時算「量不到」。"""
    if not isinstance(row, dict):
        return False
    for k in AGG_CALL_COUNT_KEYS:
        if k in row and row[k] is not None:
            return True
    for k in AGG_FLAG_KEYS:
        if row.get(k):
            return True
    return False


def call_token_total(row):
    """一次呼叫的 token 總和：explicit total 欄位優先，否則四個 part 加總；讀不到回 None。
    explicit total 候選逐一試到第一個有效數字為止：停在第一個非空但無效的候選
    （total_tokens='bad'）會遮蔽後面的有效候選（tokens=300000），全無效才 fallback 到 parts。
    supplied 的 part 任一無效（'unknown'、None、nonfinite、負數）且無有效 explicit total 時，
    整筆呼叫 unreadable（None）——不得用殘缺 subtotal 算，否則占比失真
    （殘缺資料被當小呼叫稀釋分母，或當大呼叫灌進分子）。
    負 token 計數一律拒：負數不得進分子分母或加總（走 unreadable fallback），
    否則負數扣掉總量讓占比超過 100%（300000 與 -100000 → 150%）。
    有效值取整數回傳：token 累加用已驗證整數，避免浮點溢位
    （兩個 1e308 相加 → inf → int(inf) OverflowError）。"""
    if not isinstance(row, dict):
        return None
    for k in TOTAL_TOKEN_KEYS:
        if k in row:
            n = as_number(row[k])
            if n is not None and n >= 0:
                return int(n)   # 有效 explicit total：不看 parts（parts 可能殘缺）
    parts = []
    for k in PART_TOKEN_KEYS:
        if k in row:
            # present 但無效（含 None、負數）也算 supplied：不得當沒給而用殘缺 subtotal
            n = as_number(row[k])
            if n is None or n < 0:
                return None   # supplied component 無效且無有效 explicit total → unreadable
            parts.append(int(n))
    if not parts:
        return None
    return sum(parts)


def metric1_for_seat(payload, why):
    """回傳 dict：share（0..1 或 None）、big_tokens、total_tokens、big_calls、calls、
    unknown_calls、aggregate_rows、reason（讀不到的原因）。明確彙總列（session 級
    總量）不進分子分母；沒有個別呼叫剩下時 share 是 None（量不到）。"""
    out = {'share': None, 'big_tokens': None, 'total_tokens': None,
           'big_calls': 0, 'calls': 0, 'unknown_calls': 0, 'aggregate_rows': 0,
           'reason': why}
    if payload is None:
        out['reason'] = why or '該席 usage 讀不到'
        return out
    rows = row_list(payload, CALL_LIST_KEYS)
    if rows is None:
        out['reason'] = why or 'usage 內無逐呼叫列（只有彙總數就算不出占比）'
        return out
    individual = [row for row in rows if not is_aggregate_call_row(row)]
    out['aggregate_rows'] = len(rows) - len(individual)
    if rows and not individual:
        out['reason'] = why or 'usage 列全是彙總列（session 級總量），無逐呼叫列可算占比'
        return out
    big_sum = 0      # 整數起步：累加已驗證整數 token，浮點溢位（inf）不得混進來
    all_sum = 0
    readable = 0
    for row in individual:
        out['calls'] += 1
        total = call_token_total(row)
        if total is None:
            out['unknown_calls'] += 1
            continue
        readable += 1
        all_sum += total
        if total > BIG_CALL_TOKENS:
            big_sum += total
            out['big_calls'] += 1
    out['big_tokens'] = big_sum
    out['total_tokens'] = all_sum
    if readable == 0:
        out['reason'] = why or 'token 欄位讀不到（0 筆有 token）'
        return out
    if all_sum <= 0:
        out['reason'] = why or 'token 總量為 0，算不出占比'
        return out
    out['share'] = big_sum / all_sum
    return out


def metric1(usage_map, seat_addrs, status_map=None):
    results = {}
    findings = []
    for addr in seat_addrs:
        payload, why = match_usage_payload(usage_map, addr)
        if payload is None and why is None and status_map:
            why = status_map.get(addr) or '該席 usage 讀不到'
        res = metric1_for_seat(payload, why)
        results[addr] = res
        if res['share'] is not None and res['share'] > M1_SHARE_LIMIT:
            findings.append({
                'metric': 1,
                'seat': addr,
                'share': res['share'],
                'big_calls': res['big_calls'],
                'calls': res['calls'],
                'big_tokens': res['big_tokens'],
                'total_tokens': res['total_tokens'],
            })
    return results, findings


def _session_int(value):
    """session jsonl usage 欄位只收真整數（bool／浮點／字串皆不可讀）。"""
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def metric1_from_session_jsonl(path, why=None):
    """從 session jsonl 逐行量指標 1：只收 type=='assistant' 且 message.usage
    可讀的列；token＝input_tokens＋cache_read_input_tokens＋
    cache_creation_input_tokens（任一缺失／非整數／負數 → 該列 unreadable，不進
    分子分母）；message.id 去重（同一 id 只算一次；無 id 的列跳過計 unreadable）。
    >200000 計 big。讀不到檔／無可讀列 → share=None 並寫 reason，不印 0。"""
    out = {'share': None, 'big_tokens': None, 'total_tokens': None,
           'big_calls': 0, 'calls': 0, 'unknown_calls': 0, 'aggregate_rows': 0,
           'reason': why}
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            lines = handle.readlines()
    except OSError as exc:
        out['reason'] = f'session 檔讀不到：{one_line(exc)}'
        return out
    seen_ids = set()
    big_sum = 0
    all_sum = 0
    readable = 0
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict) or rec.get('type') != 'assistant':
            continue
        message = rec.get('message')
        if not isinstance(message, dict):
            out['unknown_calls'] += 1
            continue
        msg_id = message.get('id')
        if not isinstance(msg_id, str) or not msg_id.strip():
            out['unknown_calls'] += 1   # 無 id：跳過計 unreadable
            continue
        if msg_id in seen_ids:
            continue   # 重複 message id：只算一次
        seen_ids.add(msg_id)
        out['calls'] += 1
        usage = message.get('usage')
        if not isinstance(usage, dict):
            out['unknown_calls'] += 1
            continue
        total = 0
        ok = True
        for k in ('input_tokens', 'cache_read_input_tokens',
                  'cache_creation_input_tokens'):
            v = _session_int(usage.get(k))
            if v is None or v < 0:
                ok = False
                break
            total += v
        if not ok:
            out['unknown_calls'] += 1
            continue
        readable += 1
        all_sum += total
        if total > BIG_CALL_TOKENS:
            big_sum += total
            out['big_calls'] += 1
    out['big_tokens'] = big_sum
    out['total_tokens'] = all_sum
    if readable == 0:
        out['reason'] = 'session 檔無可讀 assistant usage 列'
        return out
    if all_sum <= 0:
        out['reason'] = 'session token 總量為 0，算不出占比'
        return out
    out['share'] = big_sum / all_sum
    out['reason'] = None
    return out


def metric1_live(seat_addrs, timeout_secs):
    """live 指標 1：逐席 `fleet seat config show <席> --json` 取
    live.config_dir／live.session_id、registered.cwd，find_session_file 找檔後
    逐行量 session jsonl。讀不到 session 檔／無可讀列 → reason 寫明、share=None，
    不 fallback 到 usage payload。回傳 (results, findings)，形狀同 metric1。"""
    results = {}
    findings = []
    for addr in seat_addrs:
        payload, why = run_fleet(('seat', 'config', 'show', addr, '--json'),
                                 timeout_secs)
        if not isinstance(payload, dict):
            res = {'share': None, 'big_tokens': None, 'total_tokens': None,
                   'big_calls': 0, 'calls': 0, 'unknown_calls': 0,
                   'aggregate_rows': 0,
                   'reason': f'session 檔讀不到：seat config show 讀不到（{why or "輸出格式不符"}）'}
            results[addr] = res
            continue
        live = payload.get('live') if isinstance(payload.get('live'), dict) else {}
        registered = (payload.get('registered')
                      if isinstance(payload.get('registered'), dict) else {})
        path = find_session_file(live.get('config_dir'), live.get('session_id'),
                                 registered.get('cwd'))
        if path is None:
            res = {'share': None, 'big_tokens': None, 'total_tokens': None,
                   'big_calls': 0, 'calls': 0, 'unknown_calls': 0,
                   'aggregate_rows': 0,
                   'reason': 'session 檔讀不到：找不到 session 檔'}
            results[addr] = res
            continue
        res = metric1_from_session_jsonl(path)
        results[addr] = res
        if res['share'] is not None and res['share'] > M1_SHARE_LIMIT:
            findings.append({
                'metric': 1, 'seat': addr, 'share': res['share'],
                'big_calls': res['big_calls'], 'calls': res['calls'],
                'big_tokens': res['big_tokens'],
                'total_tokens': res['total_tokens'],
            })
    return results, findings


# --- 指標 2：可派單 × 空路 --------------------------------------------------------

def seat_rows(payload, list_keys=ROW_LIST_KEYS):
    return row_list(payload, list_keys)


TASK_LIST_KEYS = ('tasks', 'rows', 'items', 'entries')


def task_rows_of(payload, why):
    """tasks 來源的列清單。回傳 (rows, 原因)：payload 讀不到、形狀認不出（非陣列也無列
    清單）、或列全讀不到（非空清單但無可讀記錄，如 [null]）時 rows 是 None——
    那是「量不到」，不是 0 列。"""
    if payload is None:
        return (None, why or 'tasks 來源讀不到')
    rows = row_list(payload, TASK_LIST_KEYS)
    if rows is None:
        return (None, 'tasks 輸出形狀認不出或列全讀不到（非空清單但無可讀記錄）')
    return (rows, None)


def engine_alias_values(row):
    """所有可讀的 engine alias 值（小寫字串）：ENGINE_KEYS 候選逐一試，不停在
    第一個非空——generic alias（kind='lane'）不得遮蔽 engine_type='cloud'，
    否則雲端空路被當本機空路計數。非字串值不算可讀 alias。"""
    if not isinstance(row, dict):
        return []
    values = []
    for k in ENGINE_KEYS:
        v = row.get(k)
        if isinstance(v, str) and v.strip() != '':
            values.append(v.strip().lower())
    return values


def lane_idle_local(row):
    """一列（席或內層 lane）是否算「本機引擎空路」。回 (is_lane, local_or_none)。
    狀態讀取取 STATE_KEYS 中第一個非空字串（非字串 state 不得遮蔽有效 status）；
    計 idle lane 前檢查所有可讀 engine alias 的 nonlocal 提示。"""
    state = state_of(row)
    if state is None or state not in IDLE_STATES:
        return (False, None)
    engines = engine_alias_values(row)
    if not engines:
        return (True, None)  # 引擎欄位讀不到：照列，另計
    if any(hint in e for e in engines for hint in NONLOCAL_ENGINE_HINTS):
        return (False, None)
    return (True, True)


def quota_children_idle(row):
    """quota 列空路判定：children_active 與 children_running 皆為可讀整數時，
    兩者皆 0 → (True, True) 空路；任一 >0 → (False, None) 非空路；欄位缺失
    或非整數 → (None, None) 回落舊 state/idle 判定（lane_idle_local）。"""
    if not isinstance(row, dict):
        return (None, None)
    active = row.get('children_active')
    running = row.get('children_running')
    if isinstance(active, bool) or isinstance(running, bool):
        return (None, None)
    if not isinstance(active, int) or not isinstance(running, int):
        return (None, None)
    if active == 0 and running == 0:
        return (True, True)
    return (False, None)


def metric2(tasks_payload, tasks_why, seats_payload, seats_why, now_ms):
    out = {
        'dispatchable': None, 'dispatchable_reason': None,
        'idle_lanes': None, 'idle_lanes_reason': None, 'lanes_engine_unreadable': 0,
        'recent_dispatch': None, 'recent_dispatch_reason': None,
        'fired': False,
    }
    task_rows, tasks_shape_why = task_rows_of(tasks_payload, tasks_why)
    if task_rows is None:
        out['dispatchable_reason'] = tasks_shape_why
    else:
        # 可用觀察數：列存在但 state 全讀不到時回「量不到」，不報 0；空清單照實報 0
        observable = sum(1 for row in task_rows if state_of(row) is not None)
        if task_rows and observable == 0:
            out['dispatchable_reason'] = '任務列都讀不到 state 欄位，判不了可派單'
        else:
            out['dispatchable'] = sum(1 for row in task_rows if is_dispatchable(row))

    lane_rows = seat_rows(seats_payload)
    if lane_rows is None:
        out['idle_lanes_reason'] = seats_why or 'seats 來源讀不到'
    else:
        idle = 0
        engine_unreadable = 0
        state_seen = 0
        quota_unreadable = 0
        quota_decided = 0
        for row in lane_rows:
            nested = row.get('lanes') if isinstance(row.get('lanes'), list) else None
            targets = nested if nested else [row]
            for target in targets:
                if state_of(target) is not None:
                    state_seen += 1
                q_idle, q_local = quota_children_idle(target)
                if q_idle is not None:
                    quota_decided += 1
                    if q_idle:
                        idle += 1
                    continue   # children_* 判定優先，不再走 state 判定
                is_lane, local = lane_idle_local(target)
                if is_lane:
                    idle += 1
                    if local is None:
                        engine_unreadable += 1
                elif isinstance(target, dict) and state_of(target) not in IDLE_STATES:
                    # children_* 缺失或非整數、state 讀不到或非 idle：兩種判定都判不了
                    quota_unreadable += 1
        if lane_rows and state_seen == 0 and quota_unreadable == 0 and not quota_decided:
            out['idle_lanes_reason'] = 'seats 列讀不到 state 欄位'
        elif lane_rows and quota_unreadable and state_seen == 0 and not quota_decided:
            # children_* 與 state 都判不了：量不到，寫原因，不報 0
            out['idle_lanes_reason'] = (
                f'{quota_unreadable} 列 children_* 與 state 都讀不到，判不了空路')
            out['lanes_engine_unreadable'] = engine_unreadable + quota_unreadable
        else:
            out['idle_lanes'] = idle
            out['lanes_engine_unreadable'] = engine_unreadable + quota_unreadable
            if quota_unreadable:
                out['idle_lanes_reason'] = (
                    f'{quota_unreadable} 列 children_* 與 state 都讀不到，判不了空路')

    # 30 分鐘內有沒有新派工：執行中單或忙碌席的可讀活動時間。
    # 活動時間先用 now_ms 濾掉未來時間戳再選最新 eligible，未來欄位不得遮蔽過去證據。
    recent_any = False
    evidence = 0
    if task_rows:
        for row in task_rows:
            if is_running(state_of(row)):
                ms = row_activity_ms(row, now_ms)
                if ms is not None:
                    evidence += 1
                    if now_ms - ms <= M2_RECENT_DISPATCH_SECS * 1000:
                        recent_any = True
    if lane_rows:
        for row in lane_rows:
            # parent 與巢狀 lanes 列都看：明確忙碌的 parent 或 child 都算派工證據；
            # 非 idle 但不明確忙碌（offline 等）不算
            nested = row.get('lanes') if isinstance(row.get('lanes'), list) else None
            targets = [row] if nested is None else [row] + nested
            for target in targets:
                state = state_of(target)
                if state in SEAT_BUSY_STATES:
                    ms = seat_activity_ms(target, now_ms)
                    if ms is not None:
                        evidence += 1
                        if now_ms - ms <= M2_RECENT_DISPATCH_SECS * 1000:
                            recent_any = True
    if recent_any:
        out['recent_dispatch'] = True
    elif evidence > 0:
        out['recent_dispatch'] = False
    elif task_rows is None and lane_rows is None:
        out['recent_dispatch_reason'] = '任務與席位來源都讀不到，判不了 30 分鐘內有無新派工'
    else:
        out['recent_dispatch_reason'] = '活動時間欄位讀不到，判不了 30 分鐘內有無新派工'

    if (out['dispatchable'] is not None and out['idle_lanes'] is not None
            and out['recent_dispatch'] is False
            and out['dispatchable'] >= M2_DISPATCHABLE_MIN
            and out['idle_lanes'] >= M2_IDLE_LANES_MIN):
        out['fired'] = True
    return out


# --- 指標 3：超過兩小時沒人動 ------------------------------------------------------

def metric3(tasks_payload, tasks_why, now_ms):
    out = {'stale': None, 'reason': None, 'rows': [], 'no_time_rows': 0, 'fired': False}
    rows, shape_why = task_rows_of(tasks_payload, tasks_why)
    if rows is None:
        out['reason'] = shape_why
        return out
    stale = []
    no_time = 0
    eligible = 0            # 非終態且 state 讀得到的列（staleness 的評估子集）
    observable = 0          # eligible 子集裡 state 與活動時間都讀得到的列
    state_unreadable = 0
    for row in rows:
        state = state_of(row)
        # 活動時間先用 now_ms 濾掉未來時間戳再取最新（同指標 2）：未來的 updated_at
        # 不得遮蔽過去的可讀證據（started_at 等），否則時鐘偏斜的單誤報不滯單
        ms = row_activity_ms(row, now_ms)
        if state is None:
            state_unreadable += 1
        elif is_terminal(state):
            pass            # 終態列不進 staleness 評估，也不撐可觀察性
        else:
            eligible += 1
            if ms is not None:
                observable += 1
        if state is None or is_terminal(state):
            continue
        if ms is None:
            no_time += 1
            continue
        age_secs = (now_ms - ms) / 1000.0
        if age_secs > M3_STALE_SECS:
            _, ident = first_readable(row, TASK_ID_KEYS)
            _, title = first_readable(row, TITLE_KEYS)
            wait = waiting_of(row)
            if wait is None:
                wait_label = None
            elif isinstance(wait, str):
                wait_label = one_line(wait)[:80]
            else:
                wait_label = '有（型別未明）'
            stale.append({
                'task_id': ident if isinstance(ident, str) else None,
                'title': one_line(title)[:120] if isinstance(title, str) else None,
                'age_hours': round(age_secs / 3600.0, 2),
                'waiting_on': wait_label,
            })
    if rows and observable == 0 and (eligible or state_unreadable):
        # eligible（非終態）子集全無可觀察（都無活動時間、或 state 讀不到）→ 量不到，
        # 不報 0；終態列的時間戳不得撐起可觀察性、遮掉量不到的 eligible 列。
        # 空清單照實報 0；全為終態（沒有 eligible 列）也照實報 0
        out['reason'] = ('任務列（以非終態 eligible 子集評估）都讀不到 state '
                         '或活動時間欄位，判不了滯單')
        return out
    out['stale'] = len(stale)
    out['rows'] = stale
    out['no_time_rows'] = no_time
    out['fired'] = len(stale) >= 1
    return out


def confirm_metric3(m3, timeout_secs, now_ms):
    """live 指標 3 雙讀覆核：再呼叫一次 `fleet tasks --json` 算 m3_confirm，
    只有第一次與第二次都 fired（第二次 stale >= 1）才 confirmed。第二次讀不到
    payload 或 stale 為 None 時 confirm_fired=False、confirmed=False（不 crash）。
    回傳含 confirm_stale／confirm_fired／confirm_reason／confirmed 的 dict 併入 m3。"""
    payload, why = run_fleet(FLEET_TASKS_ARGV, timeout_secs)
    second = metric3(payload, why, now_ms)
    confirm_fired = bool(second['fired'] and second['stale'] is not None
                         and second['stale'] >= 1)
    return {
        'confirm_stale': second['stale'],
        'confirm_fired': confirm_fired,
        'confirm_reason': second['reason'],
        'confirmed': bool(m3['fired'] and confirm_fired),
    }


# --- 指標 4：同席短時間重複查同一件事 ----------------------------------------------

def metric4(tasks_payload, tasks_why, now_ms):
    out = {'groups': [], 'unparsable_rows': 0, 'reason': None, 'fired': False}
    rows, shape_why = task_rows_of(tasks_payload, tasks_why)
    if rows is None:
        out['reason'] = shape_why
        return out
    groups = {}
    parsable = 0
    for row in rows:
        # completed／terminal 單不排除：重複查詢的門檻以查詢建立時間為準，
        # 浪費發生過就算，與單後來完沒完成無關
        # 席只收非空字串：requester 讀不到可用字串時 fallback 到有效 assignee
        seat = first_identity_str(row, REQUESTER_KEYS)
        if seat is None:
            seat = first_identity_str(row, ASSIGNEE_KEYS)
        title = first_identity_str(row, TITLE_KEYS)
        norm_title = normalize_title(title)   # None／純標點標題都正規化成 ''
        created = None
        for k in CREATED_KEYS:
            if isinstance(row, dict) and k in row:
                candidate = ts_to_epoch_ms(row[k])
                if candidate is not None and candidate <= now_ms:
                    created = candidate
                    break
                # 讀不到或未來時間戳：繼續試其他別名——未來建立時間戳
                # （時鐘偏斜）不得提前湊滿重複查詢視窗
        # 沒有可用 seat 或正規化後非空 title 的列跳過（不得拿 'False'／空鍵當識別碼）
        if seat is None or norm_title == '' or created is None:
            out['unparsable_rows'] += 1
            continue
        parsable += 1
        key = (seat, norm_title)
        groups.setdefault(key, []).append(created)
    if rows and parsable == 0:
        # 全數讀不到必填欄位（席／標題／建立時間）→ 量不到，不報「無」；空清單照實報無
        out['reason'] = '任務列都讀不到席／標題／建立時間欄位，判不了重複查詢'
        return out
    fired_groups = []
    for (seat, norm_title), times in sorted(groups.items()):
        times.sort()
        for i in range(len(times) - (M4_REPEAT_MIN - 1)):
            window_end = times[i] + M4_WINDOW_SECS * 1000  # times 是 epoch 毫秒
            if times[i + M4_REPEAT_MIN - 1] <= window_end:
                in_window = sum(1 for t in times if times[i] <= t <= window_end)
                fired_groups.append({'seat': seat, 'title_key': norm_title,
                                     'count': in_window})
                break
    out['groups'] = fired_groups
    out['fired'] = len(fired_groups) >= 1
    return out


# --- 開單、去重、history ----------------------------------------------------------

def local_date(now_ms):
    return time.strftime('%Y-%m-%d', time.localtime(now_ms / 1000.0))


def iso_now(now_ms):
    return datetime.fromtimestamp(now_ms / 1000.0, tz=None).astimezone().isoformat(timespec='seconds')


def finding_title(metric, finding, date):
    tag = f'{TAG_PREFIX} {date}]'
    if metric == 1:
        return (f'{tag} 指標1 大呼叫占比過高：{finding["seat"]} '
                f'{finding["share"] * 100:.1f}%（>20 萬 token，門檻 >10%）')
    if metric == 2:
        return (f'{tag} 指標2 可派單積壓：{finding["dispatchable"]} 張可派、'
                f'{finding["idle_lanes"]} 條空路（門檻 ≥5/≥2）')
    if metric == 3:
        return f'{tag} 指標3 滯單：{finding["stale"]} 張超過兩小時沒人動（門檻 >2 小時）'
    return (f'{tag} 指標4 重複查詢：{finding["seat"]} 1 小時內同查詢 '
            f'{finding["count"]} 次（門檻 ≥3）')


def collect_findings(m1, m2, m3, m4, date):
    """四項指標的 findings 彙整（指標序 1→4），每項帶標題與受派席。"""
    findings = []
    for f in m1:
        findings.append({'metric': 1, 'seat': f['seat'], 'detail': f,
                         'title': finding_title(1, f, date)})
    if m2['fired']:
        findings.append({'metric': 2, 'seat': None,
                         'detail': {'dispatchable': m2['dispatchable'],
                                    'idle_lanes': m2['idle_lanes']},
                         'title': finding_title(2, {'dispatchable': m2['dispatchable'],
                                                    'idle_lanes': m2['idle_lanes']}, date)})
    if m3['fired']:
        findings.append({'metric': 3, 'seat': None,
                         'detail': {'stale': m3['stale'], 'rows': m3['rows'][:10]},
                         'title': finding_title(3, {'stale': m3['stale']}, date)})
    for g in m4['groups']:
        finding = {'seat': g['seat'], 'count': g['count']}
        findings.append({'metric': 4, 'seat': g['seat'], 'detail': finding,
                         'title': finding_title(4, finding, date)})
    return findings


def read_history(state_dir, date):
    path = os.path.join(state_dir, 'history', f'{date}.json')
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            doc = json.load(handle)
        if isinstance(doc, dict):
            return doc, None
        return (None, f'{path} 不是 JSON 物件')
    except FileNotFoundError:
        return (None, None)
    except (OSError, ValueError) as exc:
        return (None, f'{path} 讀不到：{one_line(exc)}')


def read_unresolved(state_dir):
    """未對帳建立帳本（<state-dir>/unresolved.json）：與日期無關、跨日不遺失；讀寫方式與 history 共用。"""
    path = os.path.join(state_dir, 'unresolved.json')
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            doc = json.load(handle)
        if isinstance(doc, list):
            return doc, None
        return (None, f'{path} 不是 JSON 陣列')
    except FileNotFoundError:
        return (None, None)
    except (OSError, ValueError) as exc:
        return (None, f'{path} 讀不到：{one_line(exc)}')


def migrate_legacy_unresolved(state_dir):
    """升級遷移（legacy-unresolved-lost）：unresolved.json 不存在時，把既有按日期分檔
    history 裡的未對帳建立條目遷入這個日期無關 ledger，再以 ledger 為準；寫不入、
    或 history 目錄存在卻讀不到／解析失敗，都回錯誤且在寫 ledger 前停下（fail-closed，
    不寫不完整 ledger）；目錄不存在視為空（正常）。"""
    path = os.path.join(state_dir, 'unresolved.json')
    if os.path.exists(path):
        return None
    entries, hist_dir = [], os.path.join(state_dir, 'history')
    try:
        names = [n for n in sorted(os.listdir(hist_dir)) if n.endswith('.json')]
    except FileNotFoundError:
        names = []   # history 目錄不存在：視為空（正常）
    except OSError as exc:
        return f'unresolved 遷移讀不到 history 目錄 {hist_dir}：{one_line(exc)}'
    for name in names:
        fpath = os.path.join(hist_dir, name)
        try:
            with open(fpath, encoding='utf-8') as handle:
                doc = json.load(handle)
        except (OSError, ValueError) as exc:
            return f'unresolved 遷移讀不了 {fpath}：{one_line(exc)}'
        if isinstance(doc, dict):
            entries += [e for e in doc.get('unresolved') or [] if isinstance(e, dict)]
    try:
        tmp_path = path + f'.tmp.{os.getpid()}'
        with open(tmp_path, 'w', encoding='utf-8') as handle:
            json.dump(entries, handle, ensure_ascii=False, indent=1)
            handle.write('\n')
        os.replace(tmp_path, path)
    except OSError as exc:
        return f'unresolved 遷移寫不入 {path}：{one_line(exc)}'
    return None


def dedup_pair_from_title(title):
    """從 tagged 標題解析 (metric, seat) 對：指標 1／4 的標題帶受派席（'大呼叫占比過高：'／
    '重複查詢：' 之後），指標 2／3 是機隊級（seat None）。指標號或受派席解析不出來
    回 None（不可識別，不進 pair 去重）。"""
    if not isinstance(title, str):
        return None
    m = re.search(r'指標([1-4])', title)
    if m is None:
        return None
    metric = int(m.group(1))
    seat = None
    if metric in (1, 4):
        sm = re.search(r'(?:大呼叫占比過高|重複查詢)：(\S+)', title)
        if sm is None:
            return None
        seat = sm.group(1)
    return (metric, seat)


def readback_today(tasks_payload, date):
    """回讀今日開單：標題帶今日 tag 的列；每列另帶從標題解析出的 (metric, seat) 對
    （解析不出來是 None），供 pair 去重回填。回 (列 list, 讀不到原因 or None)。"""
    if tasks_payload is None:
        return ([], 'tasks 來源讀不到，回讀不了')
    rows, shape_why = task_rows_of(tasks_payload, None)
    if rows is None:
        return ([], shape_why)
    tag = f'{TAG_PREFIX} {date}]'
    hits = []
    for row in rows:
        _, title = first_readable(row, TITLE_KEYS)
        if isinstance(title, str) and tag in title:
            key, ident = first_readable(row, TASK_ID_KEYS)
            title = one_line(title)
            hits.append({'task_id': ident if isinstance(ident, str) else None,
                         'title': title,
                         'pair': dedup_pair_from_title(title)})
    return (hits, None)


def ticket_body(finding, provenance, now_ms, date):
    lines = [
        f'seat-waste-daily 改善單（{date}，provenance={provenance}）',
        f'指標 {finding["metric"]}：{one_line(finding["title"])}',
        f'量測時間：{iso_now(now_ms)}',
        '明細：' + json.dumps(finding['detail'], ensure_ascii=False),
        '資料來源：fleet CLI（usage／seats／tasks）；本單不含對話內容。',
    ]
    return '\n'.join(lines) + '\n'


def create_ticket(title, seat, body, timeout_secs, metric, dedupe_seat=None):
    """`fleet dispatch <seat> --size S --priority P2 --parent <PARENT_TASK_ID>
    --dedupe-key seat-waste:<metric>:<dedupe_seat or fleet> <title>\\n\\n<body>`，正文是
    位置參數、不走 stdin；回 (task_id, 原因, ambiguous, deduped)。
    ambiguous=True＝結果不明：逾時（回應遺失，單可能已建）、本機 spawn 失敗
    （OSError：fleet 程式無法啟動，結果不明）或回應成功但輸出裡沒有
    可辨識單號——後續建立須停止，直到 readback 對帳；rc≠0
    是明確未建（ambiguous=False）。deduped=True＝dedupe-key 命中既有非終止任務：
    正文變成該任務的 comment、不另開（回 (既有單號 or None, None, False, True)）。
    dedupe_seat 預設：指標 1／4 用 finding 席（seat），指標 2／3 機隊級用 'fleet'。"""
    if dedupe_seat is None:
        dedupe_seat = seat if metric in (1, 4) else 'fleet'
    dedupe_key = f'seat-waste:{metric}:{dedupe_seat}'
    argv = [fleet_bin(), 'dispatch', seat, '--size', 'S', '--priority', 'P2',
            '--parent', PARENT_TASK_ID, '--dedupe-key', dedupe_key,
            f'{title}\n\n{body}']
    try:
        proc = subprocess.run(argv, capture_output=True, text=True,
                              timeout=timeout_secs, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired as exc:
        return (None, one_line(exc), True, False)   # 逾時：單可能已建 → 結果不明
    except OSError as exc:
        return (None, f'{fleet_bin()}: {one_line(exc)}', True, False)  # spawn 失敗：結果不明
    if proc.returncode != 0:
        return (None, f'fleet dispatch 結束碼 {proc.returncode}：{one_line(proc.stderr)[:160]}',
                False, False)
    out = proc.stdout or ''
    # 先試 JSON：取 deduped 布林與 task_id（容忍多空白）；解析失敗才退回文字搜尋。
    try:
        parsed = json.loads(out)
    except (ValueError, TypeError):
        parsed = None
    if isinstance(parsed, dict):
        json_task_id = parsed.get('task_id')
        if not isinstance(json_task_id, str) or not re.fullmatch(r'[0-9A-Z]{26}', json_task_id):
            json_task_id = None
        if parsed.get('deduped') is True:
            return (json_task_id, None, False, True)
        if json_task_id is not None:
            return (json_task_id, None, False, False)
        return (None, f'開單輸出裡沒有單號：{one_line(out)[:120]}', True, False)
    deduped = 'deduped' in out
    match = re.search(r'\b[0-9A-Z]{26}\b', out)
    if deduped:
        return (match.group(0) if match else None, None, False, True)
    if not match:
        return (None, f'開單輸出裡沒有單號：{one_line(out)[:120]}', True, False)
    return (match.group(0), None, False, False)


# --- 主流程 ---------------------------------------------------------------------

def parse_args(argv):
    parser = argparse.ArgumentParser(
        description=__doc__.splitlines()[0],
        formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='只量測與列表，不開單（預設）')
    mode.add_argument('--live', action='store_true', help='真的開改善單')
    parser.add_argument('--fixture-dir', default=None,
                        help='fixture 重放目錄（僅測試；只能配 --dry-run）')
    parser.add_argument('--state-dir', default=None,
                        help='狀態目錄（預設 ${AUTOPILOT_HOME:-$HOME/.autopilot}/state/seat-waste-daily）')
    parser.add_argument('--seats', default=None,
                        help='逗號分隔的完整席址（優先於 --seat-prefix；不給就掃描 fleet seats）')
    parser.add_argument('--seat-prefix', default=None,
                        help=(f'席位前綴（--seat-prefix ＞ ${SEAT_PREFIX_ENV} ＞ '
                              '掃描 fleet seats ＞ 只有席名；repo 內不寫死主機名）'))
    parser.add_argument('--ticket-to', default=None,
                        help='機隊級指標（2／3）改善單的受派席；沒給就不開這兩類')
    parser.add_argument('--now-ms', type=int, default=None,
                        help='固定時鐘（epoch 毫秒；測試用）')
    parser.add_argument('--timeout', type=int, default=DEFAULT_TIMEOUT_SECS,
                        help=f'每次 fleet 呼叫逾時秒數（預設 {DEFAULT_TIMEOUT_SECS}）')
    parser.add_argument('--max-tickets', type=int, default=MAX_TICKETS_PER_DAY,
                        help=f'每日開單上限（預設 {MAX_TICKETS_PER_DAY}）')
    parser.add_argument('--probe-session', default=None,
                        help='只探測該席的 session 檔（fleet seat config show 取 '
                             'session_id／config_dir／登記 cwd，再 find_session_file）'
                             '並印一行 JSON 後結束：找到印路徑、找不到印「讀不到」'
                             '（不印 0）；不量指標、不開單')
    args = parser.parse_args(argv)
    if args.timeout < 1:
        parser.error('--timeout 要大於 0')
    if args.seats is not None and not [p for p in args.seats.split(',') if p.strip()]:
        parser.error('--seats 要至少一個席址')
    if args.max_tickets < 0:
        parser.error('--max-tickets 要大於等於 0')
    # 選項存在性用 is not None 判斷：空字串是給了的無效路徑，不得當成「沒給」而溜進 live
    if args.fixture_dir is not None:
        if args.fixture_dir.strip() == '':
            parser.error('--fixture-dir 不可為空字串')
        if args.live:
            parser.error('--live 與 --fixture-dir 互斥：fixture 重放不是 live 證據')
    return args


def default_state_dir():
    home = os.environ.get('AUTOPILOT_HOME') or os.path.join(os.path.expanduser('~'), '.autopilot')
    return os.path.join(home, 'state', 'seat-waste-daily')


def probe_session(seat, timeout_secs):
    """--probe-session：席位 session 檔探測（診斷用，不量指標、不開單）。

    用 `fleet seat config show <席> --json` 取 live.session_id／live.config_dir
    與 registered.cwd，再 find_session_file（登記 cwd 編碼目錄外也掃）。回傳
    (結束碼, 一行 JSON)：找到 0、找不到／config 讀不到 2——狀態一律印
    'ok' 或 '讀不到'，永不印 0 冒充有資料。"""
    payload, why = run_fleet(('seat', 'config', 'show', seat, '--json'),
                             timeout_secs)
    if payload is None or not isinstance(payload, dict):
        report = {'席位': seat, 'session_id': None, '狀態': '讀不到',
                  '路徑': None, '原因': why or 'config 輸出格式不符'}
        return 2, json.dumps(report, ensure_ascii=False)
    live = payload.get('live') if isinstance(payload.get('live'), dict) else {}
    registered = (payload.get('registered')
                  if isinstance(payload.get('registered'), dict) else {})
    ok, value = session_source_status(live.get('config_dir'),
                                      live.get('session_id'),
                                      registered.get('cwd'))
    report = {'席位': seat, 'session_id': live.get('session_id'),
              '狀態': 'ok' if ok else '讀不到',
              '路徑': value if ok else None}
    return (0 if ok else 2), json.dumps(report, ensure_ascii=False)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.probe_session:
        rc, line = probe_session(args.probe_session, args.timeout)
        sys.stdout.write(line + '\n')
        return rc
    dry_run = not args.live
    seat_args = pinned_seat_args(args)
    state_dir = args.state_dir or default_state_dir()

    # 互斥鎖：一輪沒跑完不讓第二輪進來（只鎖自己，不擋人）。
    try:
        os.makedirs(state_dir, exist_ok=True)
        lock_handle = open(os.path.join(state_dir, 'seat-waste-daily.lock'), 'a+')
    except OSError as exc:
        sys.stderr.write(f'seat-waste-daily: state-dir {state_dir} 用不了：{one_line(exc)}\n')
        return 1
    try:
        fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.stdout.write('seat-waste-daily: 略過：另一個 seat-waste-daily 進行中（lock 被佔）\n')
        return 3

    # 取數。
    errors = []
    provenance = 'live'
    if args.fixture_dir is not None:
        sources, why = read_fixture_dir(args.fixture_dir)
        provenance = 'fixture-file'
        if sources is None:
            sys.stderr.write(f'seat-waste-daily: {why}\n')
            return 2
        usage_status = {}
        seat_addrs = resolve_seat_addrs(*seat_args, sources['seats'])
    else:
        sources = read_live_sources(seat_args, args.timeout)
        seat_addrs = sources['seat_addrs']
        usage_status = sources['usage_status']

    # 時間基準：--now-ms ＞ fixture 快照自帶的 now_ms 錨點 ＞ 牆鐘。
    if args.now_ms is not None:
        now_ms = float(args.now_ms)
    elif sources.get('now_ms_anchor') is not None:
        now_ms = sources['now_ms_anchor']
    else:
        now_ms = time.time() * 1000.0
    date = local_date(now_ms)

    # 指標 1～4。live 指標 1 逐席讀 session jsonl（不走 usage payload）；
    # fixture 路徑仍用 usage payload。
    if args.fixture_dir is not None:
        m1_results, m1_findings = metric1(sources['usage'], seat_addrs,
                                          sources.get('usage_status'))
    else:
        m1_results, m1_findings = metric1_live(seat_addrs, args.timeout)
    m2 = metric2(sources['tasks'], sources['tasks_why'], sources['seats'],
                 sources['seats_why'], now_ms)
    m3 = metric3(sources['tasks'], sources['tasks_why'], now_ms)
    m3.update(confirm_stale=None, confirm_fired=None, confirm_reason=None,
              confirmed=None)
    if args.fixture_dir is None:
        # live 雙讀覆核：單次讀數不穩，連續兩次都超過門檻才開單。
        m3.update(confirm_metric3(m3, args.timeout, now_ms))
        if not m3['confirmed']:
            m3['fired'] = False
    m4 = metric4(sources['tasks'], sources['tasks_why'], now_ms)

    findings = collect_findings(m1_findings, m2, m3, m4, date)

    # 去重與回讀。
    history, hist_why = read_history(state_dir, date)
    if hist_why:
        errors.append(hist_why)
    opened = list((history or {}).get('opened') or [])
    opened_titles = {entry.get('title') for entry in opened if entry.get('title')}
    history_pairs = {(entry.get('metric'), entry.get('seat')) for entry in opened}
    opened_pairs = set(history_pairs)
    opened_ids = {entry.get('task_id') for entry in opened if entry.get('task_id')}
    readback, readback_why = readback_today(sources['tasks'], date)
    if readback_why:
        errors.append(f'回讀：{readback_why}')
    readback_pairs = set()
    for row in readback:
        if row['title']:
            opened_titles.add(row['title'])
        if row['task_id']:
            opened_ids.add(row['task_id'])
        if row.get('pair') is not None:
            # 可識別 tagged 列回填 (metric, seat) 對：標題變了（占比／次數不同）
            # 同 pair 也不再開
            readback_pairs.add(row['pair'])
            opened_pairs.add(row['pair'])
    opened_today = len(opened_ids) + sum(1 for row in readback if not row['task_id'])

    # 跨次對帳：上次跑持久化的結果不明建立帳本（日期無關的 unresolved.json，跨日
    # 不遺失）；回讀已見該單（標題或（指標,席）對）→ 清除、恢復建立；未見 → 擋住。
    mig_why = migrate_legacy_unresolved(state_dir)
    pending_all, unres_why = read_unresolved(state_dir)
    ledger_why = mig_why or unres_why
    if ledger_why:
        errors.append(ledger_why)
    pending_unresolved = []
    for entry in pending_all or []:
        if not isinstance(entry, dict):
            continue
        if entry.get('title') in opened_titles or (
                entry.get('metric'), entry.get('seat')) in readback_pairs:
            continue   # 對帳到單：清除狀態恢復建立（該單已由回讀計入上限）
        pending_unresolved.append(entry)
    if pending_unresolved:
        errors.append(f'上次建立結果不明未對帳（{len(pending_unresolved)} 張）：'
                      '停止本次建立，待 readback 對帳')

    skipped = []
    would_open = []
    newly = []
    new_unresolved = []   # 本次跑新增的結果不明建立：與未對帳舊帳一併寫進日期無關的 unresolved 帳本
    unresolved_creates = len(pending_unresolved)   # 未對帳建立計入每日上限
    ambiguous_stop = bool(pending_unresolved) or ledger_why is not None   # 未對帳或 ledger 讀不到：停止本次建立
    cap = args.max_tickets
    for finding in findings:
        title = finding['title']
        pair = (finding['metric'], finding['seat'])
        if title in opened_titles:
            source = 'history' if any(title == e.get('title') for e in opened) else 'readback'
            skipped.append({'title': title, 'reason': 'dedup', 'source': source})
            continue
        if pair in opened_pairs:
            source = ('history' if pair in history_pairs
                      else 'readback' if pair in readback_pairs else 'this-run')
            skipped.append({'title': title, 'reason': 'dedup-seat', 'source': source})
            continue
        if ambiguous_stop:
            # 前一張建立結果不明：單可能已在 fleet 裡，再建就超每日上限——
            # 停止後續建立，等下一次跑時 readback 對帳。
            skipped.append({'title': title,
                            'reason': '建立結果不明：停止後續建立，待 readback 對帳'})
            continue
        if opened_today + len(newly) + len(would_open) + unresolved_creates >= cap:
            skipped.append({'title': title, 'reason': f'每日上限 {cap}'})
            continue
        recipient = finding['seat'] or args.ticket_to  # 帶席的 findings 給該席；機隊級用 --ticket-to
        if recipient is None:
            skipped.append({'title': title, 'reason': '受派席未定（--ticket-to 未給）'})
            continue
        entry = {'metric': finding['metric'], 'seat': finding['seat'],
                 'title': title, 'to': recipient}
        if dry_run:
            would_open.append(entry)
        else:
            task_id, why, ambiguous, deduped = create_ticket(
                title, recipient,
                ticket_body(finding, provenance, now_ms, date),
                args.timeout, metric=finding['metric'],
                dedupe_seat=finding['seat'] or 'fleet')
            if deduped:
                skipped.append({'title': title, 'reason': 'dedup-dispatch'})
                opened_titles.add(title)
                opened_pairs.add(pair)
                continue
            if task_id is None:
                unresolved_creates += 1   # 沒拿到 ID 都算消耗上限，不看是否解析成功
                if ambiguous:
                    new_unresolved.append({'title': title,
                                           'metric': finding['metric'],
                                           'seat': finding['seat'],
                                           'to': recipient, 'why': why})
                    errors.append(f'建立結果不明（可能已建立）：{title}：{why}；'
                                  '停止後續建立，待 readback 對帳')
                    ambiguous_stop = True
                else:
                    errors.append(f'開單失敗：{title}：{why}')
                continue
            entry['task_id'] = task_id
            newly.append(entry)
        # 每次排程／建立後更新去重集合：同標題或同 (metric, seat) 的後續
        # findings 不再重複開
        opened_titles.add(title)
        opened_pairs.add(pair)
        if entry.get('task_id'):
            opened_ids.add(entry['task_id'])

    # 日期無關 unresolved 帳本寫入（與 history 同原子寫法；dry-run 也寫）：跨日不遺失停止旗標。
    # ledger 讀不到（遷移失敗或讀取錯誤）時不覆寫：保留原檔待人工修復（fail-closed）。
    unresolved_path = os.path.join(state_dir, 'unresolved.json')
    if ledger_why is None:
        try:
            tmp_path = unresolved_path + f'.tmp.{os.getpid()}'
            with open(tmp_path, 'w', encoding='utf-8') as handle:
                json.dump(pending_unresolved + new_unresolved, handle,
                          ensure_ascii=False, indent=1)
                handle.write('\n')
            os.replace(tmp_path, unresolved_path)
        except OSError as exc:
            sys.stderr.write(f'seat-waste-daily: unresolved 寫不入 {unresolved_path}：{one_line(exc)}\n')
            return 1

    # history 寫入（dry-run 也寫：opened 空、記 would_open）。
    history_doc = {
        'schema': 'seat-waste-daily/1',
        'date': date,
        'generated_at': iso_now(now_ms),
        'mode': 'live' if not dry_run else 'dry-run',
        'provenance': provenance,
        'now_ms': now_ms,
        'sources': {
            'usage': {addr: ('ok' if sources['usage'].get(addr) is not None
                             else (usage_status.get(addr) or '無該席 usage 資料'))
                      for addr in seat_addrs},
            'seats': 'ok' if sources['seats'] is not None else sources['seats_why'],
            'tasks': 'ok' if sources['tasks'] is not None else sources['tasks_why'],
        },
        'metrics': {
            'm1': {addr: {k: v for k, v in res.items()} for addr, res in m1_results.items()},
            'm2': m2,
            'm3': {'stale': m3['stale'], 'no_time_rows': m3['no_time_rows'],
                   'rows': m3['rows'],
                   'confirm_stale': m3.get('confirm_stale'),
                   'confirm_fired': m3.get('confirm_fired')},
            'm4': {'groups': m4['groups'], 'unparsable_rows': m4['unparsable_rows']},
        },
        'findings': [{'metric': f['metric'], 'seat': f['seat'], 'title': f['title']}
                     for f in findings],
        'opened': opened + newly,
        'unresolved': pending_unresolved + new_unresolved,
        'would_open': would_open,
        'skipped_dedup': skipped,
        'errors': errors,
    }
    history_path = os.path.join(state_dir, 'history', f'{date}.json')
    try:
        os.makedirs(os.path.dirname(history_path), exist_ok=True)
        tmp_path = history_path + f'.tmp.{os.getpid()}'
        with open(tmp_path, 'w', encoding='utf-8') as handle:
            json.dump(history_doc, handle, ensure_ascii=False, indent=1)
            handle.write('\n')
        os.replace(tmp_path, history_path)
    except OSError as exc:
        sys.stderr.write(f'seat-waste-daily: history 寫不入 {history_path}：{one_line(exc)}\n')
        return 1

    # 列表。
    mode_label = 'live' if not dry_run else 'dry-run'
    print(f'seat-waste-daily {date}（mode={mode_label} provenance={provenance} '
          f'now={iso_now(now_ms)}）')
    explicit, pinned = seat_args
    if explicit:
        seat_label = f'--seats {len(seat_addrs)} 席'
    elif pinned:
        seat_label = f'前綴 {pinned if pinned.endswith("/") else pinned + "/"}'
    elif seat_addrs and seat_prefix_of(seat_addrs[0]):
        seat_label = f'前綴 {seat_prefix_of(seat_addrs[0])}（fleet seats 掃描）'
    else:
        seat_label = '席名（未釘前綴、seats 掃描不到）'
    print(f'席位（{seat_label}）：')
    for addr in seat_addrs:
        res = m1_results[addr]
        name = addr.rsplit('/', 1)[-1]
        if res['share'] is None:
            print(f'  {name:22s} 指標1 >20萬token呼叫占比：{UNREADABLE}（{res["reason"]}）')
        else:
            fired = res['share'] > M1_SHARE_LIMIT
            note = ''
            if res['unknown_calls']:
                note = f'，另有 {res["unknown_calls"]} 筆 token 欄位讀不到未計入'
            if res.get('aggregate_rows'):
                note += f'，另有 {res["aggregate_rows"]} 筆彙總列未當呼叫計'
            print(f'  {name:22s} 指標1 >20萬token呼叫占比：{res["share"] * 100:.1f}%'
                  f'（{res["big_calls"]}/{res["calls"]} 筆，'
                  f'{int(res["big_tokens"])}/{int(res["total_tokens"])} token；'
                  f'門檻 >10%{note}）' + (' → 觸發' if fired else ''))
    if m2['dispatchable'] is None:
        disp = f'{UNREADABLE}（{m2["dispatchable_reason"]}）'
    else:
        disp = f'{m2["dispatchable"]} 張'
    if m2['idle_lanes'] is None:
        lanes = f'{UNREADABLE}（{m2["idle_lanes_reason"]}）'
    else:
        lanes = f'{m2["idle_lanes"]} 條'
        if m2['lanes_engine_unreadable']:
            lanes += f'（另 {m2["lanes_engine_unreadable"]} 條引擎欄位讀不到、照列）'
    if m2['recent_dispatch'] is None:
        recent = f'{UNREADABLE}（{m2["recent_dispatch_reason"]}）'
    elif m2['recent_dispatch']:
        recent = '有'
    else:
        recent = '無'
    m2_fired = ' → 觸發' if m2['fired'] else ''
    print(f'指標2 可派單×空路：可派單 {disp}、本機空路 {lanes}、'
          f'30 分鐘內新派工：{recent}（門檻 可派單≥{M2_DISPATCHABLE_MIN} 且 '
          f'空路≥{M2_IDLE_LANES_MIN}）{m2_fired}')
    if m3['stale'] is None:
        print(f'指標3 超過兩小時沒人動：{UNREADABLE}（{m3["reason"]}）')
    elif args.fixture_dir is None:
        note = f'，另有 {m3["no_time_rows"]} 筆無時間欄位未計入' if m3['no_time_rows'] else ''
        if m3.get('confirm_stale') is None:
            suffix = '／量不到（覆核讀不到，門檻 >2 小時）'
        elif m3['confirmed']:
            suffix = f'／{m3["confirm_stale"]} 張（覆核，門檻 >2 小時） → 觸發'
        else:
            suffix = f'／{m3["confirm_stale"]} 張（覆核未達門檻，門檻 >2 小時）'
        print(f'指標3 超過兩小時沒人動：{m3["stale"]} 張（首次）{suffix}{note}')
    else:
        note = f'，另有 {m3["no_time_rows"]} 筆無時間欄位未計入' if m3['no_time_rows'] else ''
        print(f'指標3 超過兩小時沒人動：{m3["stale"]} 張（門檻 >2 小時{note}）'
              + (' → 觸發' if m3['fired'] else ''))
    if m4['reason'] is not None:
        print(f'指標4 一小時內同席同查詢≥{M4_REPEAT_MIN}：{UNREADABLE}（{m4["reason"]}）')
    elif m4['fired']:
        for g in m4['groups']:
            print(f'指標4 重複查詢：{g["seat"]} 1 小時內同查詢 {g["count"]} 次'
                  f'（門檻 ≥3） → 觸發')
    else:
        note = f'，另有 {m4["unparsable_rows"]} 筆缺席／標題／建立時間未計入' if m4['unparsable_rows'] else ''
        print(f'指標4 一小時內同席同查詢≥{M4_REPEAT_MIN}：無（門檻 ≥3 次{note}）')

    dedup_skips = [s for s in skipped if s['reason'] in ('dedup', 'dedup-seat')]
    other_skips = [s for s in skipped if s['reason'] not in ('dedup', 'dedup-seat')]
    print(f'今日開單：已開 {opened_today}／上限 {cap}；回讀到 {len(readback)} 張；'
          f'去重跳過 {len(dedup_skips)}')
    for s in other_skips:
        print(f'  未開：{s["title"]}（{s["reason"]}）')
    if dry_run:
        print(f'dry-run：未開單；擬開 {len(would_open)} 張')
        for entry in would_open:
            dedupe_seat = entry['seat'] or 'fleet'
            print(f'  擬開 fleet dispatch {json.dumps(entry["to"], ensure_ascii=False)} '
                  f'--size S --priority P2 --parent {PARENT_TASK_ID} '
                  f'--dedupe-key seat-waste:{entry["metric"]}:{dedupe_seat} '
                  f'{json.dumps(entry["title"], ensure_ascii=False)}')
    else:
        print(f'live：新開 {len(newly)} 張')
        for entry in newly:
            print(f'  已開 {entry["task_id"]} --to {entry["to"]}：{entry["title"]}')
    for err in errors:
        print(f'注意：{err}')

    # live 有 findings 卻全部開單失敗 → 非零，讓排程看得見。
    if not dry_run and findings and not newly and any(
            '開單失敗' in e for e in errors):
        return 1
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)