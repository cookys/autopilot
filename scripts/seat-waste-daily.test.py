#!/usr/bin/env python3
"""seat-waste-daily.test.py — regression for scripts/seat-waste-daily.py
（Fleet-Task: 01MAX8W9379E3BY42XWMKYMGNG）。

重放已知問題（task 契約）：
  * llm-gw 席（fleet-glm--claude）>20 萬 token 呼叫占比 39% → 指標 1 觸發。
  * autopilot 可派單被舊版報 0（清單檔不見）→ 新版從 fleet tasks --json 的列算出
    可派單 6、空路 3 → 指標 2 觸發；來源讀不到時印「量不到」不印 0。

席址解析（01MAX8W9379E3BY42XWMKYMGNG 的 leak-guard 修正）：主機名進不了 repo，所以
fixture 與本檔都用假主機名（PREFIX＝cookys/example-host/），程式裡沒有預設前綴常數。
席址依優先 --seats ＞ --seat-prefix ＞ $AUTOPILOT_SEAT_PREFIX ＞ 掃描 fleet seats ＞
只有席名；四層各一題。

反向對照（evidence-discipline §58：故意弄壞的案例先紅後綠）：
  * test_below_thresholds_do_not_fire／test_recent_dispatch_blocks_metric2：
    門檻與「30 分鐘內新派工」開關被拿掉時這兩題轉紅。
  * test_unreadable_sources_print_unreadable_not_zero：「讀不到印 0」的舊 bugs
    （本單要修的那個）出現時這題轉紅。
  * test_seat_prefix_scanned_from_fleet_cli：scan_seat_prefix 被拿掉時席址退回席名，
    對完整席址的斷言轉紅。
  * test_no_seat_prefix_literal_in_source：主機名前綴寫死回模組常數時這題轉紅。

codex gpt-6.3-astra 審查（head fe63ffb9fa7）10 條 MUST-FIX 的回歸題（先紅後綠）：
  1 fixture-live-bypass        → test_empty_fixture_dir_string_is_refused_not_live
  2 unreadable-task-metrics    → test_all_rows_missing_required_fields_print_unreadable
                                 ／test_legit_empty_lists_still_report_zero
  3 session-total-as-call      → test_session_aggregates_are_not_calls
  4 usage-address-collision    → test_usage_payloads_do_not_collide_across_same_seat_names
                                 ／test_live_stub_usage_per_seat_without_collision
  5 prefix-scan-shadowing      → test_seat_prefix_scan_sees_parent_and_nested_rows
  6 recent-dispatch-evidence   → test_recent_dispatch_evidence_includes_parent_child_and_aliases
  7 false-waiting-blocks       → test_waiting_false_is_not_a_blocker
  8 completed-repeat-exclusion → test_metric4_counts_completed_repeats
  9 nonfinite-token-count      → test_nonfinite_token_counts_are_unknown_not_crash
  10 ticket-dedup-incomplete   → test_readback_backfills_metric_seat_pair_dedup
                                 ／test_dedup_sets_update_after_each_schedule

codex 第二輪審查 7 條 MUST-FIX 的回歸題（先紅後綠；🔵 fallback-source-status
降級 follow-up，本輪不修）：
  1 completed-state-misclassified       → test_completed_tasks_neither_dispatchable_nor_stale
  2 aggregate-rows-as-calls             → test_aggregate_usage_rows_are_not_single_calls
  3 partial-token-total                 → test_partial_token_components_are_unreadable
  4 nonidle-as-dispatch                 → test_offline_seat_is_not_recent_dispatch_evidence
  5 terminal-masks-unreadable-staleness → test_terminal_timestamps_do_not_mask_unreadable_eligible
  6 nonfinite-activity-time             → test_nonfinite_or_overflow_activity_time_is_unreadable
  7 malformed-rows-as-empty             → test_malformed_nonempty_rows_are_unreadable_not_zero

codex 第三輪審查 5 條 MUST-FIX 的回歸題（先紅後綠）：
  1 null-token-component           → test_null_token_component_is_unreadable_not_subtotal
  2 total-alias-shadowing          → test_invalid_total_alias_does_not_shadow_valid_candidate
  3 future-activity-masking        → test_future_activity_does_not_mask_recent_dispatch
  4 invalid-repeat-identity        → test_invalid_repeat_identity_is_not_a_group
  5 fixture-unhashable-identifier  → test_unhashable_fixture_identifier_does_not_crash

codex 第四輪審查 6 條 MUST-FIX 的回歸題（先紅後綠）：
  1 future-metric-evidence    → test_future_timestamps_do_not_mask_metric_evidence
  2 state-alias-shadowing     → test_nonstring_state_does_not_shadow_valid_status
  3 cloud-lane-miscount       → test_cloud_lanes_are_not_counted_as_local_idle
  4 invalid-token-arithmetic  → test_negative_and_huge_token_counts_are_safe
  5 mixed-fixture-sections    → test_mixed_fixture_row_wrappers_merge_by_identifier
  6 ambiguous-create-cap      → test_ambiguous_create_stops_further_creates

全部以 subprocess 跑真腳本；fixture 重放走 --fixture-dir，live 路徑走
AUTOPILOT_FLEET_BIN 假 fleet（記錄 task create）。時鐘用 --now-ms 釘住
（2026-12-29T04:00:00Z＝1798516800000），fixture 時間錨點見
scripts/seat-waste-daily-fixtures/dispatchable-idle-lanes.json 的 _note。
"""

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SCRIPT = os.path.join(HERE, 'seat-waste-daily.py')
FIXTURES = os.path.join(HERE, 'seat-waste-daily-fixtures')
NOW_MS = 1798516800000  # 2026-12-29T04:00:00Z
PREFIX = 'cookys/example-host/'   # 假主機名：真主機名是 leak-guard 的 host 類別，進不了 repo
SEAT_A = PREFIX + 'fleet--claude'
SEAT_GLM = PREFIX + 'fleet-glm--claude'
SEAT_AP = PREFIX + 'autopilot--claude'
EXPECTED_DATE = time.strftime('%Y-%m-%d', time.localtime(NOW_MS / 1000.0))

STUB_SRC = r'''#!/usr/bin/env python3
import json, os, sys, time

argv = sys.argv[1:]

def emit(text):
    sys.stdout.write(text)

def read_file_env(name):
    path = os.environ.get(name)
    if not path:
        return None
    with open(path, 'r', encoding='utf-8') as handle:
        return handle.read()

if argv[:1] == ['usage']:
    seat = argv[argv.index('--seat') + 1] if '--seat' in argv else None
    raw = read_file_env('STUB_USAGE_FILE')
    if seat and raw:
        try:
            table = json.loads(raw)
        except ValueError:
            table = {}
        # exact key 優先；suffix fallback 只限裸席名查詢且 unambiguous（末段對得上且
        # 單一候選）——與腳本 match_usage_payload 同步，a/x 與 b/x 不互串
        if seat in table:
            emit(json.dumps(table[seat], ensure_ascii=False))
            sys.exit(0)
        if '/' not in seat:
            base = seat.rsplit('/', 1)[-1]
            hits = [payload for key, payload in table.items()
                    if isinstance(key, str) and key.rsplit('/', 1)[-1] == base]
            if len(hits) == 1:
                emit(json.dumps(hits[0], ensure_ascii=False))
                sys.exit(0)
    sys.exit(1)

if argv[:1] == ['tasks']:
    rc = os.environ.get('STUB_TASKS_RC')
    if rc:
        sys.exit(int(rc))
    # 計數本次 tasks 呼叫（STUB_FLEET_LOG + '.tasks-count'）：第二次起若設
    # STUB_TASKS_SECOND_FILE 則回該檔（指標 3 雙讀覆核）；未設時行為不變。
    count = 0
    log = os.environ.get('STUB_FLEET_LOG')
    if log:
        count_path = log + '.tasks-count'
        try:
            with open(count_path, 'r', encoding='utf-8') as handle:
                count = int(handle.read().strip() or '0')
        except (OSError, ValueError):
            count = 0
        count += 1
        with open(count_path, 'w', encoding='utf-8') as handle:
            handle.write(str(count))
    second = os.environ.get('STUB_TASKS_SECOND_FILE')
    if count >= 2 and second:
        emit(read_file_env('STUB_TASKS_SECOND_FILE') or '[]')
    else:
        emit(read_file_env('STUB_TASKS_FILE') or '[]')
    if os.environ.get('STUB_VANISH_AFTER_TASKS') == '1':
        # 取數最後一步 tasks 後自刪：dispatch spawn 時路徑已不存在 → OSError
        try:
            os.unlink(os.path.abspath(sys.argv[0]))
        except OSError:
            pass
    sys.exit(0)

if argv[:1] == ['seats']:
    rc = os.environ.get('STUB_SEATS_RC')
    if rc:
        sys.exit(int(rc))
    emit(read_file_env('STUB_SEATS_FILE') or '[]')
    sys.exit(0)

if argv[:3] == ['seat', 'config', 'show']:
    seat = argv[3] if len(argv) > 3 else ''
    raw = read_file_env('STUB_SEAT_CONFIGS_FILE')
    if seat and raw:
        try:
            table = json.loads(raw)
        except ValueError:
            table = {}
        if seat in table:
            emit(json.dumps(table[seat], ensure_ascii=False))
            sys.exit(0)
    sys.exit(1)

if argv[:1] == ['dispatch']:
    address = argv[1] if len(argv) > 1 else ''
    opts = {}
    for flag in ('--size', '--priority', '--parent', '--dedupe-key'):
        if flag in argv and argv.index(flag) + 1 < len(argv):
            opts[flag] = argv[argv.index(flag) + 1]
    positionals = []
    skip_next = False
    for i, arg in enumerate(argv[1:]):
        if skip_next:
            skip_next = False
            continue
        if arg in ('--size', '--priority', '--parent', '--dedupe-key'):
            skip_next = True
            continue
        if arg.startswith('--'):
            continue
        positionals.append(arg)
    body_arg = positionals[-1] if positionals else ''
    title, _, body = body_arg.partition('\n\n')
    if os.environ.get('STUB_DISPATCH_DEDUP') == '1':
        emit('{"deduped": true, "task_id": "01MAX8W9379E3BY42XWMK000099"}\n')
        sys.exit(0)
    if os.environ.get('STUB_DISPATCH_DEDUP') == 'spaced':
        # JSON 帶多空白：文字子字串偵測會漏，須走 json.loads
        emit('{"deduped":  true,  "task_id": "01MAX8W9379E3BY42XWMK000099"}\n')
        sys.exit(0)
    log = os.environ.get('STUB_FLEET_LOG')
    count = 0
    if log:
        try:
            with open(log, 'r', encoding='utf-8') as handle:
                count = sum(1 for line in handle if line.strip())
        except OSError:
            count = 0
        with open(log, 'a', encoding='utf-8') as handle:
            handle.write(json.dumps({'title': title, 'seat': address,
                                     'address': address, 'size': opts.get('--size'),
                                     'priority': opts.get('--priority'),
                                     'parent': opts.get('--parent'),
                                     'dedupe_key': opts.get('--dedupe-key'),
                                     'body': body},
                                    ensure_ascii=False) + '\n')
    # STUB_CREATE_MODE 模擬開單結果：timeout（腳本端 --timeout 會掐斷，結果不明）／
    # no-id（成功但無可辨識單號，結果不明）／fail（明確失敗）；預設印 26 碼 ULID
    mode = os.environ.get('STUB_CREATE_MODE')
    if mode == 'timeout':
        time.sleep(30)
    elif mode == 'no-id':
        emit('task created ok\n')
        sys.exit(0)
    elif mode == 'fail':
        sys.exit(7)
    emit('01MAX8W9379E3BY42XWMK' + format(count, '05d') + '\n')  # 26 碼 ULID
    sys.exit(0)

sys.exit(0)
'''


def write_json(path, doc):
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(doc, handle, ensure_ascii=False)
    return path


class SeatWasteDailyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='seat-waste-test-')
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.state = os.path.join(self.tmp, 'state')
        self.home = os.path.join(self.tmp, 'home')
        os.makedirs(self.home, exist_ok=True)
        self.stub = os.path.join(self.tmp, 'fleet-stub')
        with open(self.stub, 'w', encoding='utf-8') as handle:
            handle.write(STUB_SRC)
        os.chmod(self.stub, 0o755)
        self.create_log = os.path.join(self.tmp, 'creates.jsonl')

    def run_script(self, *args, fleet=None, extra_env=None, timeout=120):
        env = dict(os.environ)
        env['AUTOPILOT_HOME'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = fleet if fleet else '/nonexistent/fleet-binary'
        env['AUTOPILOT_SEAT_PREFIX'] = ''   # 預設不釘前綴；要測釘住的路徑由各題自己給
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [sys.executable, SCRIPT, *args], capture_output=True, text=True,
            cwd=REPO, env=env, timeout=timeout)

    def history(self, state_dir=None, date=EXPECTED_DATE):
        path = os.path.join(state_dir or self.state, 'history', date + '.json')
        with open(path, 'r', encoding='utf-8') as handle:
            return json.load(handle)

    def unresolved(self, state_dir=None):
        path = os.path.join(state_dir or self.state, 'unresolved.json')
        with open(path, 'r', encoding='utf-8') as handle:
            return json.load(handle)

    def creates(self):
        if not os.path.exists(self.create_log):
            return []
        with open(self.create_log, 'r', encoding='utf-8') as handle:
            return [json.loads(line) for line in handle if line.strip()]

    def fixture_args(self, fixture_dir=FIXTURES, extra=()):
        return ('--dry-run', '--fixture-dir', fixture_dir,
                '--now-ms', str(NOW_MS), '--state-dir', self.state, *extra)

    # --- 驗收：fixture 重放觸發指標 1、2 ---------------------------------------

    def test_fixture_replay_triggers_metric1_and_metric2(self):
        proc = self.run_script(*self.fixture_args())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = proc.stdout
        # 三席出表
        for name in ('fleet--claude', 'fleet-glm--claude', 'autopilot--claude'):
            self.assertIn(name, out)
        # 指標 1：llm-gw 席 39% > 10%
        self.assertIn('指標1', out)
        self.assertIn('39.0%', out)
        self.assertIn(SEAT_GLM, out)
        glm_line = [line for line in out.splitlines() if 'fleet-glm--claude' in line][0]
        self.assertIn('觸發', glm_line)
        # 指標 2：可派單 6 ≥5、空路 3 ≥2、30 分鐘內無新派工
        self.assertIn('指標2', out)
        self.assertIn('可派單 6 張', out)
        self.assertIn('本機空路 3 條', out)
        m2_line = [line for line in out.splitlines() if line.startswith('指標2')][0]
        self.assertIn('觸發', m2_line)
        doc = self.history()
        self.assertEqual({f['metric'] for f in doc['findings']}, {1, 2})
        m1 = [f for f in doc['findings'] if f['metric'] == 1][0]
        self.assertEqual(m1['seat'], SEAT_GLM)
        self.assertAlmostEqual(doc['metrics']['m1'][SEAT_GLM]['share'], 0.39, places=4)
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 6)
        self.assertEqual(doc['metrics']['m2']['idle_lanes'], 3)
        self.assertFalse(doc['metrics']['m2']['recent_dispatch'])
        # dry-run 不開單；機隊級指標 2 沒給 --ticket-to 就不擬開（受派席未定）
        self.assertEqual(self.creates(), [])
        self.assertIn('擬開 1 張', out)
        self.assertIn('受派席未定', out)
        # 給了 --ticket-to 則兩類都擬開
        proc2 = self.run_script(*self.fixture_args(
            extra=('--ticket-to', SEAT_AP)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertIn('擬開 2 張', proc2.stdout)
        self.assertEqual(self.creates(), [])

    def test_fixture_replay_uses_embedded_clock_anchor(self):
        # 裸重放（不加 --now-ms）：快照自帶的 now_ms 錨點讓重放確定 → 只觸發指標 1、2
        proc = self.run_script('--dry-run', '--fixture-dir', FIXTURES,
                               '--state-dir', self.state)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual({f['metric'] for f in doc['findings']}, {1, 2})
        self.assertEqual(doc['now_ms'], NOW_MS)
        self.assertIn('39.0%', proc.stdout)
        self.assertIn('可派單 6 張', proc.stdout)

    def test_llm_gw_fixture_alone_triggers_metric1_only(self):
        fix = os.path.join(self.tmp, 'fix-llmgw')
        os.makedirs(fix)
        shutil.copy(os.path.join(FIXTURES, 'llm-gw-token-share.json'), fix)
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual([f['metric'] for f in doc['findings']], [1])
        # tasks/seats 來源不在 → 指標 2、3 量不到，不觸發
        self.assertIn('指標2', proc.stdout)
        self.assertIn('量不到', proc.stdout)
        self.assertNotIn('指標3 超過兩小時沒人動：0 張', proc.stdout)

    def test_dispatchable_fixture_alone_triggers_metric2_only(self):
        fix = os.path.join(self.tmp, 'fix-dispatch')
        os.makedirs(fix)
        shutil.copy(os.path.join(FIXTURES, 'dispatchable-idle-lanes.json'), fix)
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual([f['metric'] for f in doc['findings']], [2])
        self.assertIn('可派單 6 張', proc.stdout)
        # 已知問題二：舊版報 0 的 autopilot 可派單，新版算得出 6 張（3 張請求席是 autopilot）
        self.assertNotIn('可派單 0 張', proc.stdout)
        self.assertIn('指標1', proc.stdout)
        self.assertIn('量不到', proc.stdout)

    def test_session_aggregates_are_not_calls(self):
        # session-total-as-call：sessions 彙總列不是單次呼叫，不進呼叫清單候選；
        # 只有 sessions 時指標 1 量不到，不得把 session 總量當一笔大呼叫觸發
        fix = os.path.join(self.tmp, 'fix-sessions-only')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'sessions.json'), {
            'usage': {SEAT_A: {'sessions': [
                {'session_id': 's1', 'total_tokens': 900000},   # 彙總 >20 萬，非單次呼叫
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn('觸發', proc.stdout)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertIsNone(res['share'])
        self.assertEqual(res['calls'], 0)
        self.assertEqual(res['unknown_calls'], 0)
        # sessions 與 calls 并存：只算 calls（占比 25% → 觸發），session 總量不攪進分母
        fix2 = os.path.join(self.tmp, 'fix-sessions-mixed')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'mixed.json'), {
            'usage': {SEAT_A: {
                'sessions': [{'session_id': 's1', 'total_tokens': 900000}],
                'calls': ([{'input_tokens': 150000, 'output_tokens': 100000}]
                          + [{'input_tokens': 100000, 'output_tokens': 87500}
                             for _ in range(4)]),   # 250000／1000000 → 25%
            }},
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        res2 = doc2['metrics']['m1'][SEAT_A]
        self.assertAlmostEqual(res2['share'], 0.25, places=4)
        self.assertEqual(res2['total_tokens'], 1000000)

    # --- 反向對照：門檻與開關 ---------------------------------------------------

    def test_below_thresholds_do_not_fire(self):
        fix = os.path.join(self.tmp, 'fix-below')
        os.makedirs(fix)
        # 占比 210000/4210000 ≈ 4.99% <10%；可派單 4 <5；空路 1 <2
        # 「小呼叫」每筆剛好 200000 token（不 >200000，不算大呼叫），共 20 筆 4000000
        write_json(os.path.join(fix, 'below.json'), {
            'usage': {SEAT_A: {'calls': [
                {'input_tokens': 150000, 'output_tokens': 60000},
            ] + [{'input_tokens': 100000, 'output_tokens': 100000}
                 for _ in range(20)]}},
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK00010%d' % i,
                 'title': '單%d' % i, 'state': 'open',
                 'created_at': '2026-12-29T03:30:00Z',
                 'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i)}
                for i in range(4)
            ],
            'seats': [
                {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
                {'seat': PREFIX + 'busy-seat', 'state': 'busy', 'engine': 'local',
                 'activity_at': '2026-12-29T03:10:00Z'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn('觸發', proc.stdout)
        doc = self.history()
        self.assertEqual(doc['findings'], [])
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 4)
        self.assertEqual(doc['metrics']['m2']['idle_lanes'], 1)
        self.assertFalse(doc['metrics']['m2']['recent_dispatch'])

    def test_recent_dispatch_blocks_metric2(self):
        fix = os.path.join(self.tmp, 'fix-recent')
        os.makedirs(fix)
        doc = json.load(open(os.path.join(
            FIXTURES, 'dispatchable-idle-lanes.json'), encoding='utf-8'))
        # 把唯一執行中單的活動時間挪到 2 分鐘前 → 30 分鐘內有新派工 → 指標 2 不觸發
        for row in doc['tasks']:
            if row.get('state') == 'running':
                row['updated_at'] = '2026-12-29T03:58:00Z'
        write_json(os.path.join(fix, 'recent.json'), doc)
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        m2_line = [line for line in proc.stdout.splitlines()
                   if line.startswith('指標2')][0]
        self.assertIn('30 分鐘內新派工：有', m2_line)
        self.assertNotIn('觸發', m2_line)
        hist = self.history()
        self.assertNotIn(2, [f['metric'] for f in hist['findings']])

    def test_recent_dispatch_evidence_includes_parent_child_and_aliases(self):
        # recent-dispatch-evidence：30 分鐘條件看 busy parent 與 child 列，
        # 含 seat activity 時間戳別名（busy_since／last_active_at）
        fix = os.path.join(self.tmp, 'fix-recent-evidence')
        os.makedirs(fix)
        doc = json.load(open(os.path.join(
            FIXTURES, 'dispatchable-idle-lanes.json'), encoding='utf-8'))
        doc['seats'] = [
            {'seat': SEAT_A, 'state': 'idle', 'engine': 'local',
             'activity_at': '2026-12-29T01:00:00Z'},
            {'seat': SEAT_GLM, 'state': 'idle', 'engine': 'local',
             'activity_at': '2026-12-29T01:05:00Z'},
            {'seat': SEAT_AP, 'state': 'idle', 'engine': 'local',
             'activity_at': '2026-12-29T01:10:00Z'},
            # 忙碌 parent：活動時間只有別名 busy_since（5 分鐘前）——舊版讀不到
            {'seat': PREFIX + 'host-a', 'state': 'busy', 'engine': 'local',
             'busy_since': '2026-12-29T03:55:00Z'},
            # idle parent＋巢狀忙碌 child：child 的 last_active_at 別名 10 分鐘前
            {'seat': PREFIX + 'host-b', 'state': 'idle', 'engine': 'local',
             'lanes': [{'seat': PREFIX + 'lane-1', 'state': 'busy',
                        'engine': 'local',
                        'last_active_at': '2026-12-29T03:50:00Z'}]},
        ]
        write_json(os.path.join(fix, 'recent-evidence.json'), doc)
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        m2_line = [line for line in proc.stdout.splitlines()
                   if line.startswith('指標2')][0]
        self.assertIn('30 分鐘內新派工：有', m2_line)
        self.assertNotIn('量不到', m2_line)
        self.assertNotIn('觸發', m2_line)
        hist = self.history()
        self.assertNotIn(2, [f['metric'] for f in hist['findings']])

    def test_unreadable_sources_print_unreadable_not_zero(self):
        # fleet 程式不存在：全部量不到、結束碼 0，絕不印 0
        proc = self.run_script('--dry-run', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state,
                               fleet='/nonexistent/fleet-binary')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = proc.stdout
        self.assertIn('量不到', out)
        self.assertNotIn('可派單 0 張', out)
        self.assertNotIn('指標3 超過兩小時沒人動：0 張', out)
        self.assertNotIn('指標1 >20萬token呼叫占比：0.0%', out)
        self.assertIn('注意', out)  # 回讀量不到等註記
        # fleet 在但 tasks 結束碼非零：可派單量不到（舊 bug 就是這裡報 0）
        proc = self.run_script('--dry-run', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, fleet=self.stub,
                               extra_env={'STUB_TASKS_RC': '1',
                                          'STUB_SEATS_FILE': write_json(
                                              os.path.join(self.tmp, 'seats.json'),
                                              [{'seat': SEAT_A, 'state': 'idle',
                                                'engine': 'local'}])})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('可派單 量不到', proc.stdout)

    def test_waiting_false_is_not_a_blocker(self):
        # false-waiting-blocks：waiting=false 正規化為無 blocker，不得擋 dispatchability
        fix = os.path.join(self.tmp, 'fix-waiting-false')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'waiting-false.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK00080%d' % i,
                 'title': '單%d' % i, 'state': 'open', 'waiting': False,
                 'created_at': '2026-12-29T03:30:00Z',
                 'updated_at': '2026-12-29T03:35:00Z'}
                for i in range(5)
            ],
            'seats': [
                {'seat': PREFIX + 'lane-a', 'state': 'idle', 'engine': 'local'},
                {'seat': PREFIX + 'lane-b', 'state': 'idle', 'engine': 'local'},
                {'seat': PREFIX + 'busy', 'state': 'busy', 'engine': 'local',
                 'activity_at': '2026-12-29T01:00:00Z'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('可派單 5 張', proc.stdout)
        doc = self.history()
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 5)

    def test_all_rows_missing_required_fields_print_unreadable(self):
        # unreadable-task-metrics：列存在但必填欄位全讀不到 → 指標 2／3／4 回「量不到」，不回 0／無
        fix = os.path.join(self.tmp, 'fix-no-fields')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'no-fields.json'), {
            'tasks': [{'task_id': '01MAX8W9379E3BY42XWMK000601'},
                      {'task_id': '01MAX8W9379E3BY42XWMK000602'}],
            'seats': [{'seat': SEAT_A}, {'seat': SEAT_GLM}, {'seat': SEAT_AP}],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('可派單 量不到', proc.stdout)
        self.assertIn('指標3 超過兩小時沒人動：量不到', proc.stdout)
        self.assertIn('指標4 一小時內同席同查詢≥3：量不到', proc.stdout)
        self.assertNotIn('可派單 0 張', proc.stdout)
        self.assertNotIn('指標3 超過兩小時沒人動：0 張', proc.stdout)
        doc = self.history()
        self.assertIsNone(doc['metrics']['m2']['dispatchable'])
        self.assertIsNone(doc['metrics']['m3']['stale'])
        self.assertEqual(doc['metrics']['m4']['groups'], [])
        self.assertEqual(doc['metrics']['m4']['unparsable_rows'], 2)

    def test_legit_empty_lists_still_report_zero(self):
        # 保留合法空清單結果：清單真的是空的 → 0／無，不是量不到
        fix = os.path.join(self.tmp, 'fix-empty-lists')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'empty.json'),
                   {'tasks': [], 'seats': []})
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('可派單 0 張', proc.stdout)
        self.assertIn('本機空路 0 條', proc.stdout)
        self.assertIn('指標3 超過兩小時沒人動：0 張', proc.stdout)
        self.assertIn('指標4 一小時內同席同查詢≥3：無', proc.stdout)
        doc = self.history()
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 0)
        self.assertEqual(doc['metrics']['m3']['stale'], 0)

    # --- 指標 3、4 與欄位候選 ---------------------------------------------------

    def test_metric3_stale_ticket_fires(self):
        fix = os.path.join(self.tmp, 'fix-stale')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'stale.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK000201', 'title': '擱置單',
                 'state': 'open', 'created_at': '2026-12-28T20:00:00Z',
                 'updated_at': '2026-12-29T00:30:00Z'},   # 3.5h 前 → 滯
                {'task_id': '01MAX8W9379E3BY42XWMK000202', 'title': '新單',
                 'state': 'open', 'created_at': '2026-12-29T03:00:00Z',
                 'updated_at': '2026-12-29T03:00:00Z'},   # 1h 前 → 不滯
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual([f['metric'] for f in doc['findings']], [3])
        self.assertEqual(doc['metrics']['m3']['stale'], 1)
        self.assertEqual(doc['metrics']['m3']['rows'][0]['task_id'],
                         '01MAX8W9379E3BY42XWMK000201')
        self.assertIn('指標3 超過兩小時沒人動：1 張', proc.stdout)
        self.assertIn('觸發', proc.stdout)

    def test_metric4_repeat_query(self):
        fix = os.path.join(self.tmp, 'fix-m4')
        os.makedirs(fix)

        def tickets(count):
            return [
                {'task_id': '01MAX8W9379E3BY42XWMK00030%d' % i,
                 'title': '查同一件事', 'state': 'queued', 'requester': SEAT_A,
                 'created_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10),
                 'updated_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10)}
                for i in range(count)
            ]

        write_json(os.path.join(fix, 'm4.json'), {'tasks': tickets(3)})
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual([f['metric'] for f in doc['findings']], [4])
        self.assertEqual(doc['metrics']['m4']['groups'][0]['count'], 3)
        self.assertIn('指標4', proc.stdout)
        self.assertIn('觸發', proc.stdout)
        # 只有 2 次 → 不觸發
        fix2 = os.path.join(self.tmp, 'fix-m4-two')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'm4.json'), {'tasks': tickets(2)})
        proc = self.run_script('--dry-run', '--fixture-dir', fix2,
                               '--now-ms', str(NOW_MS),
                               '--state-dir', os.path.join(self.tmp, 'state2'))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn('觸發', proc.stdout)

    def test_metric4_counts_completed_repeats(self):
        # completed-repeat-exclusion：指標 4 不排除 completed 單——門檻以查詢建立時間為準，
        # 重複查詢的浪費與單後來完沒完成無關
        fix = os.path.join(self.tmp, 'fix-m4-completed')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'm4-completed.json'), {'tasks': [
            {'task_id': '01MAX8W9379E3BY42XWMK000901', 'title': '查同一件事',
             'state': 'queued', 'requester': SEAT_A,
             'created_at': '2026-12-29T03:10:00Z'},
            {'task_id': '01MAX8W9379E3BY42XWMK000902', 'title': '查同一件事',
             'state': 'done', 'requester': SEAT_A,
             'created_at': '2026-12-29T03:20:00Z'},
            {'task_id': '01MAX8W9379E3BY42XWMK000903', 'title': '查同一件事',
             'state': 'done', 'requester': SEAT_A,
             'created_at': '2026-12-29T03:30:00Z'},
        ]})
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual([f['metric'] for f in doc['findings']], [4])
        self.assertEqual(doc['metrics']['m4']['groups'][0]['count'], 3)
        self.assertIn('觸發', proc.stdout)

    def test_nonfinite_token_counts_are_unknown_not_crash(self):
        # nonfinite-token-count：數字轉換拒 nonfinite（inf/nan），未讀得總量走既有
        # unknown-call 處理，不得 crash（舊版 int(inf) 會 OverflowError）
        fix = os.path.join(self.tmp, 'fix-nonfinite')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'nonfinite.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': float('inf')},    # JSON Infinity 字面量
                {'total_tokens': float('nan')},    # JSON NaN 字面量
                {'input_tokens': 'inf', 'output_tokens': 'nan'},  # 字串形也收斂成讀不到
                {'input_tokens': 100000, 'output_tokens': 50000},  # 150000 可讀，非大呼叫
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertEqual(res['calls'], 4)
        self.assertEqual(res['unknown_calls'], 3)
        self.assertAlmostEqual(res['share'], 0.0)
        self.assertIn('另有 3 筆 token 欄位讀不到未計入', proc.stdout)
        # 全數 nonfinite：readable 0 → 量不到，照樣不 crash
        fix2 = os.path.join(self.tmp, 'fix-nonfinite-all')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'nonfinite-all.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': float('inf')},
                {'total_tokens': float('nan')},
            ]}},
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        res2 = doc2['metrics']['m1'][SEAT_A]
        self.assertIsNone(res2['share'])
        self.assertEqual(res2['unknown_calls'], 2)
        self.assertIn('量不到', proc2.stdout)

    def test_alternative_field_names_parsed(self):
        # 欄位不寫死：status/activity_at/updated_ms/rows/name/total_tokens 都收
        fix = os.path.join(self.tmp, 'fix-fields')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'fields.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': 300000},    # explicit total → 大呼叫
            ] + [{'total_tokens': 200000} for _ in range(4)]   # 小呼叫（不 >200000）
               + [{'total_tokens': 100000}]}},   # 總量 1200000 → 占比 25%
            'tasks': (
                [{'status': 'open', 'activity_at': '2026-12-29T03:40:00Z'}
                 for _ in range(5)]
                + [{'state': 'running', 'updated_ms': 1798514400000}]  # 03:20Z
            ),
            'seats': {'rows': [
                {'name': 'lane-a', 'state': 'idle', 'engine': 'local'},
                {'name': 'lane-b', 'state': 'idle', 'engine': 'local'},
            ]},
        })
        # 席址掃描不到（seats 列只有 lane-a／lane-b，對不上 SEAT_NAMES）→ 靠 --seat-prefix 釘住
        proc = self.run_script(*self.fixture_args(
            fixture_dir=fix, extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual({f['metric'] for f in doc['findings']}, {1, 2})
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 5)
        self.assertEqual(doc['metrics']['m2']['idle_lanes'], 2)
        self.assertAlmostEqual(doc['metrics']['m1'][SEAT_A]['share'], 0.25, places=4)

    # --- live 路：上限、去重、回讀、鎖 ------------------------------------------

    def live_stub_env(self, tasks, seats, usage, create_mode=None):
        env = {'STUB_FLEET_LOG': self.create_log}
        if tasks is not None:
            env['STUB_TASKS_FILE'] = write_json(
                os.path.join(self.tmp, 'tasks.json'), tasks)
        if seats is not None:
            env['STUB_SEATS_FILE'] = write_json(
                os.path.join(self.tmp, 'seats.json'), seats)
        if usage is not None:
            env['STUB_USAGE_FILE'] = write_json(
                os.path.join(self.tmp, 'usage.json'), usage)
            # live 指標 1 改讀 session jsonl：把 usage calls 轉成逐則 assistant
            # usage（token 全部放 input_tokens），並給 stub seat config show
            # 一份席 → session 檔對照；沒有 session 檔的席走「讀不到」路徑。
            configs = {}
            for idx, (seat, payload) in enumerate(sorted(usage.items())):
                calls = payload.get('calls') if isinstance(payload, dict) else None
                if not isinstance(calls, list):
                    continue
                config_dir = os.path.join(self.tmp, 'session-home', str(idx))
                cwd = '/work/session-%d' % idx
                encoded = re.sub(r'[^a-zA-Z0-9]', '-', cwd)
                session_id = '11111111-2222-3333-4444-%012d' % idx
                dest_dir = os.path.join(config_dir, 'projects', encoded)
                os.makedirs(dest_dir, exist_ok=True)
                lines = []
                for j, call in enumerate(calls):
                    if not isinstance(call, dict):
                        continue
                    total = sum(v for k, v in call.items()
                                if k in ('input_tokens', 'output_tokens',
                                         'cache_read_input_tokens',
                                         'cache_creation_input_tokens')
                                and isinstance(v, int) and not isinstance(v, bool))
                    if 'total_tokens' in call and isinstance(call['total_tokens'], int):
                        total = call['total_tokens']
                    lines.append(json.dumps({
                        'type': 'assistant',
                        'message': {'id': f'msg-{idx}-{j}', 'usage': {
                            'input_tokens': total,
                            'cache_read_input_tokens': 0,
                            'cache_creation_input_tokens': 0}}}))
                with open(os.path.join(dest_dir, session_id + '.jsonl'), 'w',
                          encoding='utf-8') as handle:
                    handle.write('\n'.join(lines) + ('\n' if lines else ''))
                configs[seat] = {'live': {'config_dir': config_dir,
                                          'session_id': session_id},
                                 'registered': {'cwd': cwd}}
            if configs:
                env['STUB_SEAT_CONFIGS_FILE'] = write_json(
                    os.path.join(self.tmp, 'seat-configs.json'), configs)
        if create_mode:
            env['STUB_CREATE_MODE'] = create_mode
        return env

    def four_finding_snapshot(self):
        tasks = (
            [{'task_id': '01MAX8W9379E3BY42XWMK00040%d' % i,
              'title': '可派單%d' % i, 'state': 'open',
              'created_at': '2026-12-29T03:30:00Z',
              'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i * 5)}
             for i in range(5)]
            + [{'task_id': '01MAX8W9379E3BY42XWMK000410', 'title': '滯單',
                'state': 'running', 'assignee': SEAT_A,
                'created_at': '2026-12-28T20:00:00Z',
                'updated_at': '2026-12-29T00:30:00Z'}]
            + [{'task_id': '01MAX8W9379E3BY42XWMK00042%d' % i,
                'title': '查同一件事', 'state': 'queued', 'requester': SEAT_AP,
                'created_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10),
                'updated_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10)}
             for i in range(3)]
        )
        seats = [
            {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
            {'seat': SEAT_GLM, 'state': 'idle', 'engine': 'local'},
            {'seat': PREFIX + 'busy', 'state': 'busy', 'engine': 'local',
             'activity_at': '2026-12-29T03:10:00Z'},
        ]
        usage = {SEAT_A: {'calls': [
            {'input_tokens': 150000, 'output_tokens': 100000},   # 250000 大呼叫
        ] + [{'input_tokens': 100000, 'output_tokens': 87500}
             for _ in range(4)]}}   # 4×187500=750000 小呼叫 → 總量 1000000，占比 25%
        return tasks, seats, usage

    def test_live_caps_at_three_and_dedups_via_history(self):
        tasks, seats, usage = self.four_finding_snapshot()
        env = self.live_stub_env(tasks, seats, usage)
        base = ('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                '--ticket-to', SEAT_AP)
        proc = self.run_script(*base, fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual({f['metric'] for f in doc['findings']}, {1, 2, 3, 4})
        # 4 張 findings、上限 3 → 開指標 1、2、3 的；指標 4 被上限擋
        created = self.creates()
        self.assertEqual(len(created), 3)
        self.assertEqual([c['seat'] for c in created],
                         [SEAT_A, SEAT_AP, SEAT_AP])
        # dispatch 參數：--size S／--priority P2／--parent 系列父單／--dedupe-key
        # 指標 1 用 finding 席、指標 2／3 機隊級用 fleet
        self.assertEqual([c['address'] for c in created],
                         [SEAT_A, SEAT_AP, SEAT_AP])
        self.assertTrue(all(c['size'] == 'S' for c in created))
        self.assertTrue(all(c['priority'] == 'P2' for c in created))
        self.assertTrue(all(c['parent'] == '01MAX8W9379E3BY42XWMKYMGNG'
                            for c in created))
        self.assertEqual([c['dedupe_key'] for c in created],
                         [f'seat-waste:1:{SEAT_A}', 'seat-waste:2:fleet',
                          'seat-waste:3:fleet'])
        joined = ' '.join(c['title'] for c in created)
        for metric in ('指標1', '指標2', '指標3'):
            self.assertIn(metric, joined)
        self.assertNotIn('指標4', joined)
        self.assertIn('每日上限 3', proc.stdout)
        self.assertEqual(len(doc['opened']), 3)
        # 同一日第二跑：history 去重，不再開
        proc = self.run_script(*base, fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(len(self.creates()), 3)
        self.assertIn('已開 3', proc.stdout)
        doc = self.history()
        self.assertEqual(len(doc['opened']), 3)
        self.assertEqual(len(doc['skipped_dedup']), 4)

    def test_readback_dedup_skips_same_title(self):
        m1_title = (f'[seat-waste {EXPECTED_DATE}] 指標1 大呼叫占比過高：{SEAT_A} '
                    f'25.0%（>20 萬 token，門檻 >10%）')
        tasks = [{'task_id': '01MAX8W9379E3BY42XWMK000501', 'title': m1_title,
                  'state': 'done'}]
        usage = {SEAT_A: {'calls': [
            {'input_tokens': 150000, 'output_tokens': 100000},   # 250000 → 占比 25.0%
        ] + [{'input_tokens': 100000, 'output_tokens': 87500}
             for _ in range(4)]}}   # 4×187500 小呼叫，總量 1000000
        env = self.live_stub_env(tasks, None, usage)
        # seats 來源沒給（掃描不到前綴）→ --seat-prefix 釘住，標題裡的席址才對得上
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--seat-prefix', PREFIX,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('回讀到 1 張', proc.stdout)
        self.assertEqual(self.creates(), [])  # 指標 1 的標題今日已開過 → 回讀去重
        doc = self.history()
        self.assertEqual(len(doc['findings']), 1)
        self.assertEqual(doc['skipped_dedup'][0]['source'], 'readback')

    def test_dispatch_creates_ticket_with_size_parent_and_dedupe_key(self):
        tasks, seats, usage = self.four_finding_snapshot()
        env = self.live_stub_env(tasks, seats, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               '--max-tickets', '1', fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        created = self.creates()
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0]['address'], SEAT_A)
        self.assertEqual(created[0]['size'], 'S')
        self.assertEqual(created[0]['priority'], 'P2')
        self.assertEqual(created[0]['parent'], '01MAX8W9379E3BY42XWMKYMGNG')
        self.assertEqual(created[0]['dedupe_key'], f'seat-waste:1:{SEAT_A}')
        opened = self.history()['opened']
        self.assertEqual(len(opened), 1)
        # stub 預設回 01MAX8W9379E3BY42XWMK00000（count=0），opened task_id 為 26 碼單號
        self.assertEqual(opened[0]['task_id'], '01MAX8W9379E3BY42XWMK00000')
        self.assertRegex(opened[0]['task_id'], r'^[0-9A-Z]{26}$')

    def _m3_confirm_env(self, second_tasks):
        # 只放非終態滯單列（updated_at 遠早於 NOW_MS 04:00Z）；seats 給 []、
        # usage 給 {} → 指標 1 讀不到、指標 2 可派單/空路皆不達門檻、指標 4
        # 單列不成組，其他指標不誤觸。第二次 tasks 呼叫回 second_tasks。
        stale_row = [{'task_id': '01MAX8W9379E3BY42XWMK000610',
                      'title': '滯單', 'state': 'running', 'assignee': SEAT_A,
                      'created_at': '2026-12-28T20:00:00Z',
                      'updated_at': '2026-12-29T00:30:00Z'}]
        env = self.live_stub_env(stale_row, [], {})
        env['STUB_TASKS_SECOND_FILE'] = write_json(
            os.path.join(self.tmp, 'tasks-second.json'), second_tasks)
        return env

    def test_metric3_confirm_below_threshold_second_read_does_not_open(self):
        # 第一次滯單 1、覆核讀數 0 → 未 confirmed：無指標 3 finding、不開指標 3 單，
        # 列印同時出現首次與覆核數字
        env = self._m3_confirm_env([])
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               '--max-tickets', '10', '--seat-prefix', PREFIX,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn(3, {f['metric'] for f in self.history()['findings']})
        self.assertEqual(self.creates(), [])
        doc = self.history()
        self.assertEqual(doc['metrics']['m3']['stale'], 1)
        self.assertEqual(doc['metrics']['m3']['confirm_stale'], 0)
        self.assertFalse(doc['metrics']['m3']['confirm_fired'])
        m3_line = [ln for ln in proc.stdout.splitlines() if ln.startswith('指標3')][0]
        self.assertIn('指標3 超過兩小時沒人動：1 張（首次）／0 張（覆核未達門檻', m3_line)
        self.assertNotIn('→ 觸發', m3_line)

    def test_metric3_confirm_both_reads_fire_opens_ticket(self):
        # 兩次都滯單 >=1 → confirmed：指標 3 finding 產出、--ticket-to 下開出單
        stale_row = [{'task_id': '01MAX8W9379E3BY42XWMK000620',
                      'title': '滯單', 'state': 'running', 'assignee': SEAT_A,
                      'created_at': '2026-12-28T20:00:00Z',
                      'updated_at': '2026-12-29T00:30:00Z'}]
        env = self._m3_confirm_env(stale_row)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               '--max-tickets', '10', '--seat-prefix', PREFIX,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn(3, {f['metric'] for f in self.history()['findings']})
        created = self.creates()
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0]['dedupe_key'], 'seat-waste:3:fleet')
        doc = self.history()
        self.assertEqual(doc['metrics']['m3']['stale'], 1)
        self.assertEqual(doc['metrics']['m3']['confirm_stale'], 1)
        self.assertTrue(doc['metrics']['m3']['confirm_fired'])
        m3_line = [ln for ln in proc.stdout.splitlines() if ln.startswith('指標3')][0]
        self.assertIn('指標3 超過兩小時沒人動：1 張（首次）／1 張（覆核，門檻 >2 小時） → 觸發',
                      m3_line)

    def test_dispatch_deduped_hit_skips_without_opening(self):
        tasks, seats, usage = self.four_finding_snapshot()
        env = dict(self.live_stub_env(tasks, seats, usage),
                   STUB_DISPATCH_DEDUP='1')
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])  # deduped 只 comment、不另開
        doc = self.history()
        self.assertEqual(doc['opened'], [])
        deduped = [s for s in doc['skipped_dedup']
                   if s['reason'] == 'dedup-dispatch']
        self.assertGreaterEqual(len(deduped), 1)
        self.assertNotIn('建立結果不明', proc.stdout)

    def test_dispatch_deduped_spaced_json_skips_without_opening(self):
        # json-dedup-detection：deduped JSON 帶多空白時仍須以 json.loads 偵測
        # → skipped_dedup reason 'dedup-dispatch'、opened 不增
        tasks, seats, usage = self.four_finding_snapshot()
        env = dict(self.live_stub_env(tasks, seats, usage),
                   STUB_DISPATCH_DEDUP='spaced')
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])
        doc = self.history()
        self.assertEqual(doc['opened'], [])
        deduped = [s for s in doc['skipped_dedup']
                   if s['reason'] == 'dedup-dispatch']
        self.assertGreaterEqual(len(deduped), 1)
        self.assertFalse(any('建立結果不明' in e for e in doc['errors']), doc['errors'])

    def test_quota_seats_children_counts_idle_lanes(self):
        # quota 形狀：children_* 皆 0 計空路、>0 不計；缺欄位回落舊 state 判定
        def quota_fixture(rows):
            fix = os.path.join(self.tmp, 'fix-quota-' + str(len(rows)))
            os.makedirs(fix, exist_ok=True)
            tasks = [{'status': 'open', 'activity_at': '2026-12-29T03:40:00Z'}
                     for _ in range(5)] + [
                         {'status': 'running', 'activity_at': '2026-12-29T03:20:00Z'}]
            write_json(os.path.join(fix, 'quota.json'),
                       {'seats': rows, 'tasks': tasks})
            return fix
        # ① 兩條 children 皆 0 + 一條 running → 空路 2，指標 2 觸發
        fix = quota_fixture([
            {'member': SEAT_A, 'courier': PREFIX, 'children_active': 0,
             'children_running': 0},
            {'member': SEAT_GLM, 'courier': PREFIX, 'children_active': 0,
             'children_running': 0},
            {'member': SEAT_AP, 'courier': PREFIX, 'children_active': 1,
             'children_running': 0},
        ])
        proc = self.run_script(*self.fixture_args(
            fixture_dir=fix, extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual(doc['metrics']['m2']['idle_lanes'], 2)
        self.assertEqual({f['metric'] for f in doc['findings']}, {2})
        # ② children 非整數回落 state idle 判定（idle 計、busy 不計）
        fix2 = quota_fixture([
            {'member': SEAT_A, 'courier': PREFIX, 'children_active': '0',
             'children_running': '0', 'state': 'idle', 'engine': 'local'},
            {'member': SEAT_GLM, 'courier': PREFIX, 'children_active': 0,
             'state': 'busy', 'engine': 'local'},
        ])
        proc2 = self.run_script('--dry-run', '--fixture-dir', fix2,
                                '--now-ms', str(NOW_MS),
                                '--state-dir', os.path.join(self.tmp, 'state-quota2'),
                                '--seat-prefix', PREFIX)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history(os.path.join(self.tmp, 'state-quota2'))
        self.assertEqual(doc2['metrics']['m2']['idle_lanes'], 1)

    def test_quota_unreadable_row_counts_and_writes_reason(self):
        # quota-unreadable：一列 children 皆 0 計空路；另一列 children 缺失且
        # 無 state → 兩種判定都判不了：idle_lanes=1、lanes_engine_unreadable=1、
        # 且 idle_lanes_reason 非空（不只 state_seen==0 時才寫）
        fix = os.path.join(self.tmp, 'fix-quota-unreadable')
        os.makedirs(fix, exist_ok=True)
        tasks = [{'status': 'open', 'activity_at': '2026-12-29T03:40:00Z'}
                 for _ in range(5)] + [
                     {'status': 'running', 'activity_at': '2026-12-29T03:20:00Z'}]
        write_json(os.path.join(fix, 'quota.json'), {
            'seats': [
                {'member': SEAT_A, 'courier': PREFIX,
                 'children_active': 0, 'children_running': 0},
                {'member': SEAT_GLM, 'courier': PREFIX},
            ],
            'tasks': tasks})
        proc = self.run_script('--dry-run', '--fixture-dir', fix,
                               '--now-ms', str(NOW_MS),
                               '--state-dir', os.path.join(self.tmp, 'state-quota-unreadable'),
                               '--seat-prefix', PREFIX)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        m2 = self.history(os.path.join(self.tmp, 'state-quota-unreadable'))['metrics']['m2']
        self.assertEqual(m2['idle_lanes'], 1)
        self.assertEqual(m2['lanes_engine_unreadable'], 1)
        self.assertTrue(m2['idle_lanes_reason'], m2)

    def test_metric1_live_reads_session_jsonl_with_dedup(self):
        # live 指標 1 逐則讀 session jsonl：重複 message id 只算一次、
        # 缺欄位列計 unreadable、>20 萬列計 big
        config_dir = os.path.join(self.tmp, 'jsonl-home')
        cwd = '/work/jsonl-seat'
        encoded = re.sub(r'[^a-zA-Z0-9]', '-', cwd)
        session_id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
        dest_dir = os.path.join(config_dir, 'projects', encoded)
        os.makedirs(dest_dir, exist_ok=True)
        rows = [
            {'type': 'assistant', 'message': {'id': 'm1', 'usage': {
                'input_tokens': 150000, 'cache_read_input_tokens': 60000,
                'cache_creation_input_tokens': 10000}}},   # 220000 大
            {'type': 'assistant', 'message': {'id': 'm1', 'usage': {
                'input_tokens': 999999, 'cache_read_input_tokens': 0,
                'cache_creation_input_tokens': 0}}},       # 重複 id，忽略
            {'type': 'assistant', 'message': {'id': 'm2', 'usage': {
                'input_tokens': 100000}}},                 # 缺欄位 unreadable
            {'type': 'assistant', 'message': {'id': 'm3', 'usage': {
                'input_tokens': 50000, 'cache_read_input_tokens': 0,
                'cache_creation_input_tokens': 0}}},
            {'type': 'user', 'message': {'id': 'm4', 'usage': {
                'input_tokens': 999999, 'cache_read_input_tokens': 0,
                'cache_creation_input_tokens': 0}}},       # 非 assistant 忽略
        ]
        with open(os.path.join(dest_dir, session_id + '.jsonl'), 'w',
                  encoding='utf-8') as handle:
            for row in rows:
                handle.write(json.dumps(row) + '\n')
        configs = {SEAT_A: {'live': {'config_dir': config_dir,
                                     'session_id': session_id},
                            'registered': {'cwd': cwd}}}
        env = {'STUB_FLEET_LOG': self.create_log,
               'STUB_SEAT_CONFIGS_FILE': write_json(
                   os.path.join(self.tmp, 'jsonl-configs.json'), configs)}
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--seats', SEAT_A,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        res = self.history()['metrics']['m1'][SEAT_A]
        self.assertEqual(res['big_calls'], 1)
        self.assertEqual(res['calls'], 3)          # m1、m2、m3（重複 m1 不算）
        self.assertEqual(res['unknown_calls'], 1)  # m2 缺欄位
        self.assertEqual(res['total_tokens'], 270000)
        self.assertAlmostEqual(res['share'], 220000 / 270000, places=4)
        self.assertEqual(len(self.creates()), 1)   # 81% > 10% 觸發開單

    def test_metric1_live_missing_session_file_reports_unreadable(self):
        configs = {SEAT_A: {'live': {'config_dir': os.path.join(self.tmp, 'nope'),
                                     'session_id': 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'},
                            'registered': {'cwd': '/work/missing'}}}
        env = {'STUB_FLEET_LOG': self.create_log,
               'STUB_SEAT_CONFIGS_FILE': write_json(
                   os.path.join(self.tmp, 'missing-configs.json'), configs)}
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--seats', SEAT_A,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        res = self.history()['metrics']['m1'][SEAT_A]
        self.assertIsNone(res['share'])
        self.assertIn('session 檔讀不到', res['reason'])
        self.assertEqual(self.creates(), [])

    def test_live_with_fixture_dir_is_refused(self):
        proc = self.run_script('--live', '--fixture-dir', FIXTURES,
                               '--state-dir', self.state)
        self.assertEqual(proc.returncode, 2)

    def test_empty_fixture_dir_string_is_refused_not_live(self):
        # fixture-live-bypass：--live --fixture-dir "" 不得溜進 live；空字串路徑要拒
        proc = self.run_script('--live', '--fixture-dir', '',
                               '--state-dir', self.state)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])
        self.assertFalse(os.path.exists(os.path.join(self.state, 'history')))
        # 空字串就算沒配 --live 也是參數錯誤（選項存在性用 is not None 判斷）
        proc = self.run_script('--dry-run', '--fixture-dir', '',
                               '--state-dir', self.state)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)

    # --- 席址解析：掃描／釘住／--seats，主機名不寫死在 repo ----------------------

    def test_seat_prefix_scanned_from_fleet_cli(self):
        # 反向對照：scan_seat_prefix 拿掉（或 fleet seats 沒回席址）時，席址退回只有席名，
        # 下面對完整席址的斷言轉紅。
        seats = [
            {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
            {'seat': PREFIX + 'busy', 'state': 'busy', 'engine': 'local',
             'activity_at': '2026-12-29T03:10:00Z'},
        ]
        usage = {SEAT_A: {'calls': [
            {'input_tokens': 150000, 'output_tokens': 100000},   # 250000 → 占比 25.0%
        ] + [{'input_tokens': 100000, 'output_tokens': 87500}
             for _ in range(4)]}}   # 4×187500 小呼叫，總量 1000000
        env = self.live_stub_env(None, seats, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn(f'前綴 {PREFIX}（fleet seats 掃描）', proc.stdout)
        created = self.creates()
        self.assertEqual(created[0]['seat'], SEAT_A)   # 掃描出的前綴，不是光席名
        doc = self.history()
        self.assertAlmostEqual(doc['metrics']['m1'][SEAT_A]['share'], 0.25, places=4)

    def test_seat_prefix_env_and_seats_flag_override_scan(self):
        # $AUTOPILOT_SEAT_PREFIX 給預設前綴；--seats 又優先於它（原樣用，不加前綴）
        seats = [{'seat': PREFIX + 'fleet--claude', 'state': 'idle', 'engine': 'local'}]
        usage = {SEAT_GLM: {'calls': [{'input_tokens': 150000, 'output_tokens': 100000},
                                      {'input_tokens': 100000, 'output_tokens': 87500},
                                      {'input_tokens': 100000, 'output_tokens': 87500},
                                      {'input_tokens': 100000, 'output_tokens': 87500},
                                      {'input_tokens': 100000, 'output_tokens': 87500}]}}
        env = self.live_stub_env(None, seats, usage)
        base = ('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                '--ticket-to', SEAT_AP)
        proc = self.run_script(*base, fleet=self.stub, extra_env=dict(
            env, AUTOPILOT_SEAT_PREFIX=PREFIX.rstrip('/')))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn(f'席位（前綴 {PREFIX}）：', proc.stdout)   # env 勝過掃描
        self.assertNotIn('fleet seats 掃描', proc.stdout)
        self.assertEqual(self.creates()[0]['seat'], SEAT_GLM)
        # --seats 只給兩席，前綴與席名都自己帶；--seat-prefix／env 都不影響
        fix = os.path.join(self.tmp, 'fix-seats-flag')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'seats-flag.json'), {'usage': usage})
        proc2 = self.run_script('--dry-run', '--fixture-dir', fix,
                                '--now-ms', str(NOW_MS),
                                '--state-dir', os.path.join(self.tmp, 'state-seats'),
                                '--seats', SEAT_GLM,
                                '--seat-prefix', 'cookys/ignored/')
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertIn('--seats 1 席', proc2.stdout)
        doc = self.history(os.path.join(self.tmp, 'state-seats'))
        self.assertEqual([f['metric'] for f in doc['findings']], [1])
        self.assertEqual(doc['findings'][0]['seat'], SEAT_GLM)
        # --seats 空字串是參數錯誤（結束碼 2）
        proc3 = self.run_script('--dry-run', '--seats', '  ',
                                '--state-dir', self.state)
        self.assertEqual(proc3.returncode, 2)

    def test_usage_payloads_do_not_collide_across_same_seat_names(self):
        # usage-address-collision：--seats a/fleet--claude,b/fleet--claude 各自 payload
        # 不得串——先 exact key 命中；suffix fallback 只限 unambiguous 的裸席名查詢
        fix = os.path.join(self.tmp, 'fix-collide')
        os.makedirs(fix)
        big = {'calls': ([{'input_tokens': 150000, 'output_tokens': 100000}]
                         + [{'input_tokens': 100000, 'output_tokens': 87500}
                            for _ in range(4)])}   # 250000／1000000 → 25%
        small = {'calls': [{'input_tokens': 10000, 'output_tokens': 5000}
                           for _ in range(5)]}     # 無大呼叫 → 0%
        # 鍵序刻意把 hostb 放前面：舊版 suffix 先命中會把 small 給 hosta
        write_json(os.path.join(fix, 'collide.json'), {
            'usage': {'hostb/fleet--claude': small, 'hosta/fleet--claude': big},
        })
        proc = self.run_script('--dry-run', '--fixture-dir', fix,
                               '--now-ms', str(NOW_MS),
                               '--state-dir', self.state,
                               '--seats', 'hosta/fleet--claude,hostb/fleet--claude')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        m1 = doc['metrics']['m1']
        self.assertAlmostEqual(m1['hosta/fleet--claude']['share'], 0.25, places=4)
        self.assertAlmostEqual(m1['hostb/fleet--claude']['share'], 0.0, places=4)
        m1_seats = [f['seat'] for f in doc['findings'] if f['metric'] == 1]
        self.assertEqual(m1_seats, ['hosta/fleet--claude'])   # 只有 hosta 觸發，席址對
        # 裸席名查詢遇到兩個末段相同的鍵 → ambiguous → 量不到，不猜
        fix2 = os.path.join(self.tmp, 'fix-collide-bare')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'collide-bare.json'), {
            'usage': {'hosta/fleet--claude': big, 'hostb/fleet--claude': small},
        })
        proc2 = self.run_script('--dry-run', '--fixture-dir', fix2,
                                '--now-ms', str(NOW_MS),
                                '--state-dir', os.path.join(self.tmp, 'state-collide'),
                                '--seats', 'fleet--claude')
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history(os.path.join(self.tmp, 'state-collide'))
        res = doc2['metrics']['m1']['fleet--claude']
        self.assertIsNone(res['share'])
        self.assertEqual([f for f in doc2['findings'] if f['metric'] == 1], [])

    def test_live_stub_usage_per_seat_without_collision(self):
        # 同一題走 live：stub 的 usage 查詢也要 exact 優先、不串席（測試 stub 同步改）
        seats = [{'seat': PREFIX + 'busy', 'state': 'idle', 'engine': 'local'}]
        big = {'calls': ([{'input_tokens': 150000, 'output_tokens': 100000}]
                         + [{'input_tokens': 100000, 'output_tokens': 87500}
                            for _ in range(4)])}   # 25%
        small = {'calls': [{'input_tokens': 10000, 'output_tokens': 5000}
                           for _ in range(5)]}     # 0%
        env = self.live_stub_env([], seats,
                                 {'hostb/fleet--claude': small,
                                  'hosta/fleet--claude': big})   # b 在前：舊 stub 會串
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state,
                               '--seats', 'hosta/fleet--claude,hostb/fleet--claude',
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        m1 = doc['metrics']['m1']
        self.assertAlmostEqual(m1['hosta/fleet--claude']['share'], 0.25, places=4)
        self.assertAlmostEqual(m1['hostb/fleet--claude']['share'], 0.0, places=4)
        created = self.creates()
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0]['seat'], 'hosta/fleet--claude')  # 開給對的席

    def test_seat_prefix_scan_sees_parent_and_nested_rows(self):
        # prefix-scan-shadowing：掃描同時看 parent 與 nested 列；identifier 候選逐一試
        # 到找到 qualified address 為止（'seat' 候選對不上時接著試 'name'）
        # ① parent 列帶 qualified 席址＋巢狀 lane：舊版只看 nested → 掃描不到前綴
        seats_parent = [
            {'seat': 'grp-1', 'name': SEAT_GLM, 'state': 'idle',
             'lanes': [{'seat': 'lane-x', 'state': 'idle'}]},
        ]
        env = self.live_stub_env([], seats_parent, None)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn(f'前綴 {PREFIX}（fleet seats 掃描）', proc.stdout)
        # ② 巢狀列帶 qualified 席址（parent 對不上）：巢狀照樣掃得到（回歸守護）
        state2 = os.path.join(self.tmp, 'state-nested')
        seats_nested = [
            {'seat': 'grp-2', 'state': 'idle',
             'lanes': [{'seat': SEAT_A, 'state': 'idle', 'engine': 'local'}]},
        ]
        env2 = self.live_stub_env([], seats_nested, None)
        proc2 = self.run_script('--live', '--now-ms', str(NOW_MS),
                                '--state-dir', state2,
                                fleet=self.stub, extra_env=env2)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertIn(f'前綴 {PREFIX}（fleet seats 掃描）', proc2.stdout)

    def test_readback_backfills_metric_seat_pair_dedup(self):
        # ticket-dedup-incomplete：回讀列的標題share不同（標題去重擋不住）但
        # (metric, seat) 對相同 → 從標題解析 pair 回填去重集合，擋重复開單
        m1_title = (f'[seat-waste {EXPECTED_DATE}] 指標1 大呼叫占比過高：{SEAT_A} '
                    f'13.0%（>20 萬 token，門檻 >10%）')   # 13% ≠ 本轮 25% → 標題不同
        tasks = [{'task_id': '01MAX8W9379E3BY42XWMK001001', 'title': m1_title,
                  'state': 'done'}]
        usage = {SEAT_A: {'calls': ([{'input_tokens': 150000, 'output_tokens': 100000}]
                                    + [{'input_tokens': 100000, 'output_tokens': 87500}
                                       for _ in range(4)])}}   # 25% → 本輪標題是 25.0%
        env = self.live_stub_env(tasks, None, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--seat-prefix', PREFIX,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])   # pair 去重擋住（標題去重擋不住）
        doc = self.history()
        self.assertEqual(len(doc['findings']), 1)
        self.assertEqual(doc['skipped_dedup'][0]['reason'], 'dedup-seat')
        self.assertEqual(doc['skipped_dedup'][0]['source'], 'readback')

    def test_dedup_sets_update_after_each_schedule(self):
        # 每次排程／建立後更新去重集合：同 (metric, seat) 兩張 findings
        # （同席兩件事各重複 ≥3 次、標題不同）只排／開一張
        tasks = ([{'task_id': '01MAX8W9379E3BY42XWMK00110%d' % i,
                   'title': '查甲事情', 'state': 'queued', 'requester': SEAT_A,
                   'created_at': '2026-12-29T03:1%d:00Z' % i}
                  for i in range(3)]
                 + [{'task_id': '01MAX8W9379E3BY42XWMK00120%d' % i,
                     'title': '查乙事情', 'state': 'queued', 'requester': SEAT_A,
                     'created_at': '2026-12-29T03:2%d:00Z' % i}
                    for i in range(4)])   # 4 次 → 兩組標題不同（3 次 vs 4 次）、同席同 pair
        env = self.live_stub_env(tasks, [], None)
        base = ('--now-ms', str(NOW_MS), '--state-dir', self.state,
                '--seats', SEAT_A)
        # dry-run：兩張 findings 只擬開一張，另一張 dedup-seat
        proc = self.run_script('--dry-run', *base, fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        m4_findings = [f for f in doc['findings'] if f['metric'] == 4]
        self.assertEqual(len(m4_findings), 2)
        self.assertEqual(len(doc['would_open']), 1)
        pair_skips = [s for s in doc['skipped_dedup'] if s['reason'] == 'dedup-seat']
        self.assertEqual(len(pair_skips), 1)
        self.assertEqual(self.creates(), [])
        # live：只開一張
        state2 = os.path.join(self.tmp, 'state-live-dedup')
        proc2 = self.run_script('--live', '--now-ms', str(NOW_MS),
                                '--state-dir', state2, '--seats', SEAT_A,
                                fleet=self.stub, extra_env=env)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertEqual(len(self.creates()), 1)
        doc2 = self.history(state2)
        pair_skips2 = [s for s in doc2['skipped_dedup'] if s['reason'] == 'dedup-seat']
        self.assertEqual(len(pair_skips2), 1)

    def test_unpinned_seats_fall_back_to_seat_names(self):
        # 沒有 --seats／前綴／env，且 seats 來源掃描不到（只有 llm-gw 的 usage 快照）：
        # 席址退回席名，usage 鍵末段仍對得上 → 指標 1 照樣觸發；不印 0、不 invent 前綴
        fix = os.path.join(self.tmp, 'fix-unpinned')
        os.makedirs(fix)
        shutil.copy(os.path.join(FIXTURES, 'llm-gw-token-share.json'), fix)
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('席名（未釘前綴、seats 掃描不到）', proc.stdout)
        doc = self.history()
        self.assertEqual([f['metric'] for f in doc['findings']], [1])
        self.assertAlmostEqual(doc['metrics']['m1']['fleet-glm--claude']['share'],
                               0.39, places=4)

    def test_no_seat_prefix_literal_in_source(self):
        # 反向對照：主機名是 leak-guard 的 host 類別，寫死回 DEFAULT_SEAT_PREFIX 那種
        # 模組常數會被 pre-commit 擋。席址前綴只能來自 --seats／--seat-prefix／env／掃描，
        # 所以原始碼裡不該有任何帶斜線的 ALL_CAPS 字串常數（那正是前綴常數的形狀）。
        with open(SCRIPT, 'r', encoding='utf-8') as handle:
            src = handle.read()
        self.assertNotIn('DEFAULT_SEAT_PREFIX', src,
                         'DEFAULT_SEAT_PREFIX 回來了：主機名寫死會被 leak-guard 擋')
        offenders = [m.group(1) for m in re.finditer(
            r"^([A-Z][A-Z0-9_]*)\s*=\s*(['\"])([^'\"]*)\2", src, re.M) if '/' in m.group(3)]
        self.assertEqual(offenders, [], f'席址前綴寫死回模組常數：{offenders}')

    def test_lock_busy_exits_3(self):
        os.makedirs(self.state, exist_ok=True)
        lock_path = os.path.join(self.state, 'seat-waste-daily.lock')
        with open(lock_path, 'a+') as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            proc = self.run_script(*self.fixture_args())
            self.assertEqual(proc.returncode, 3)
            self.assertIn('略過', proc.stdout)

    def test_dry_run_writes_history_with_schema(self):
        proc = self.run_script(*self.fixture_args())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual(doc['schema'], 'seat-waste-daily/1')
        self.assertEqual(doc['mode'], 'dry-run')
        self.assertEqual(doc['provenance'], 'fixture-file')
        self.assertEqual(doc['date'], EXPECTED_DATE)
        self.assertEqual(doc['opened'], [])
        self.assertGreaterEqual(len(doc['would_open']), 1)

    # --- codex 第二輪審查 7 條 MUST-FIX 的回歸（先紅後綠） ------------------------

    def test_completed_tasks_neither_dispatchable_nor_stale(self):
        # completed-state-misclassified：completed 是終態——5 張 completed、無 blocker、
        # 3 小時前更新，不得進可派單（指標 2）或滯單（指標 3）計數；
        # 指標 4 仍要含 completed 單（重複查詢的浪費與單完沒完成無關）
        fix = os.path.join(self.tmp, 'fix-completed')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'completed.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK00130%d' % i,
                 'title': '完成單%d' % i, 'state': 'completed',
                 'created_at': '2026-12-28T20:00:00Z',
                 'updated_at': '2026-12-29T01:00:00Z'}   # 3 小時前
                for i in range(5)
            ],
            'seats': [
                {'seat': PREFIX + 'lane-a', 'state': 'idle', 'engine': 'local'},
                {'seat': PREFIX + 'lane-b', 'state': 'idle', 'engine': 'local'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 0)   # 不是 5
        self.assertEqual(doc['metrics']['m3']['stale'], 0)          # 不是 5
        self.assertNotIn('可派單 5 張', proc.stdout)
        self.assertNotIn('指標3 超過兩小時沒人動：5 張', proc.stdout)
        self.assertEqual(doc['findings'], [])
        # 指標 4 仍含 completed 單：3 張 completed 同查詢 1 小時內 → 觸發
        fix2 = os.path.join(self.tmp, 'fix-completed-m4')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'completed-m4.json'), {'tasks': [
            {'task_id': '01MAX8W9379E3BY42XWMK00140%d' % i,
             'title': '查同一件事', 'state': 'completed', 'requester': SEAT_A,
             'created_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10)}
            for i in range(3)
        ]})
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc.stderr)
        doc2 = self.history()
        self.assertEqual([f['metric'] for f in doc2['findings']], [4])
        self.assertEqual(doc2['metrics']['m4']['groups'][0]['count'], 3)

    def test_aggregate_usage_rows_are_not_single_calls(self):
        # aggregate-rows-as-calls：session_id＋call_count 的列是彙總列（session 級總量），
        # 不得當一筆大呼叫算進指標 1；無個別呼叫剩下時回「量不到」，不報 100% oversized
        fix = os.path.join(self.tmp, 'fix-agg-only')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'agg-only.json'), {
            'usage': {SEAT_A: {'calls': [
                {'session_id': 's1', 'call_count': 10, 'total_tokens': 300000},
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn('觸發', proc.stdout)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertIsNone(res['share'])   # 舊版：300000 >20萬 → 100% oversized
        self.assertEqual(res['calls'], 0)
        self.assertIn('量不到', proc.stdout)
        # 彙總列與個別呼叫並存：彙總列不進分子分母，占比只由個別呼叫算（25%）
        fix2 = os.path.join(self.tmp, 'fix-agg-mixed')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'agg-mixed.json'), {
            'usage': {SEAT_A: {'calls': [
                {'session_id': 's1', 'call_count': 10, 'total_tokens': 300000},
                {'session_id': 's2', 'aggregate': True, 'total_tokens': 500000},
                {'input_tokens': 150000, 'output_tokens': 100000},   # 250000 大呼叫
            ] + [{'input_tokens': 100000, 'output_tokens': 87500}
                 for _ in range(4)]}},   # 4×187500=750000 → 總量 1000000、占比 25%
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        res2 = doc2['metrics']['m1'][SEAT_A]
        self.assertAlmostEqual(res2['share'], 0.25, places=4)
        self.assertEqual(res2['calls'], 5)
        self.assertEqual(res2['total_tokens'], 1000000)
        self.assertEqual(res2['aggregate_rows'], 2)

    def test_partial_token_components_are_unreadable(self):
        # partial-token-total：supplied part token 任一無效（如 'unknown'）且無有效
        # explicit total → 該呼叫標 unreadable，不得用殘缺 subtotal 算；
        # input_tokens='unknown'、output_tokens=100 不得得可讀的 0.0%
        fix = os.path.join(self.tmp, 'fix-partial')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'partial.json'), {
            'usage': {SEAT_A: {'calls': [
                {'input_tokens': 'unknown', 'output_tokens': 100},
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertIsNone(res['share'])   # 舊版：subtotal 100 → 0.0% 可讀
        self.assertEqual(res['calls'], 1)
        self.assertEqual(res['unknown_calls'], 1)
        self.assertIn('量不到', proc.stdout)
        # 殘缺呼叫與可讀呼叫並存：殘缺那筆不進分子分母（總量剛好 1000000）
        fix2 = os.path.join(self.tmp, 'fix-partial-mixed')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'partial-mixed.json'), {
            'usage': {SEAT_A: {'calls': [
                {'input_tokens': 'unknown', 'output_tokens': 100},   # 無效→整筆 unreadable
                {'input_tokens': 150000, 'output_tokens': 100000},   # 250000 大呼叫
            ] + [{'input_tokens': 100000, 'output_tokens': 87500}
                 for _ in range(4)]}},   # 4×187500=750000 → 總量 1000000、占比 25%
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        res2 = doc2['metrics']['m1'][SEAT_A]
        self.assertAlmostEqual(res2['share'], 0.25, places=6)
        self.assertEqual(res2['total_tokens'], 1000000)   # 舊版：1000100（含殘缺 subtotal）
        self.assertEqual(res2['unknown_calls'], 1)

    def test_offline_seat_is_not_recent_dispatch_evidence(self):
        # nonidle-as-dispatch：指標 2 只認 affirmative busy/running 狀態才算派工證據；
        # 非 idle（含 offline）不得算——offline 席 2 分鐘前更新＋running 任務 1 小時前，
        # 不得誤報「30 分鐘內新派工：有」壓制指標 2
        fix = os.path.join(self.tmp, 'fix-offline')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'offline.json'), {
            'tasks': (
                [{'task_id': '01MAX8W9379E3BY42XWMK00150%d' % i,
                  'title': '可派單%d' % i, 'state': 'open',
                  'created_at': '2026-12-29T03:30:00Z',
                  'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i * 5)}
                 for i in range(5)]
                + [{'task_id': '01MAX8W9379E3BY42XWMK001510', 'title': '執行中單',
                    'state': 'running', 'assignee': SEAT_A,
                    'created_at': '2026-12-28T20:00:00Z',
                    'updated_at': '2026-12-29T03:00:00Z'}]   # 1 小時前
            ),
            'seats': [
                {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
                {'seat': SEAT_GLM, 'state': 'idle', 'engine': 'local'},
                {'seat': PREFIX + 'offline-host', 'state': 'offline',
                 'engine': 'local',
                 'activity_at': '2026-12-29T03:58:00Z'},   # 2 分鐘前但 offline，非忙碌證據
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        m2_line = [line for line in proc.stdout.splitlines()
                   if line.startswith('指標2')][0]
        self.assertIn('30 分鐘內新派工：無', m2_line)
        self.assertIn('觸發', m2_line)   # 可派單 5 ≥5、空路 2 ≥2、無近期派工
        doc = self.history()
        self.assertFalse(doc['metrics']['m2']['recent_dispatch'])
        self.assertIn(2, [f['metric'] for f in doc['findings']])

    def test_terminal_timestamps_do_not_mask_unreadable_eligible(self):
        # terminal-masks-unreadable-staleness：指標 3 可觀察性要在 eligible（非終態）
        # 子集評估——done 有 updated_at＋open 無時間戳 → eligible 全無時間戳 →
        # 「量不到」，不得報 0 stale（終態列的時間戳不能撐起可觀察性）
        fix = os.path.join(self.tmp, 'fix-terminal-mask')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'terminal-mask.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK001601', 'title': '完成單',
                 'state': 'done', 'updated_at': '2026-12-29T03:50:00Z'},
                {'task_id': '01MAX8W9379E3BY42XWMK001602', 'title': '待處理單',
                 'state': 'open'},   # 無時間戳：eligible 子集無可觀察列
            ],
            'seats': [],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('指標3 超過兩小時沒人動：量不到', proc.stdout)
        self.assertNotIn('指標3 超過兩小時沒人動：0 張', proc.stdout)
        doc = self.history()
        self.assertIsNone(doc['metrics']['m3']['stale'])
        # 反向守護：eligible 有時間戳時照實報 0（終態列不影響）
        fix2 = os.path.join(self.tmp, 'fix-terminal-ok')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'terminal-ok.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK001611', 'title': '完成單',
                 'state': 'done', 'updated_at': '2026-12-29T03:50:00Z'},
                {'task_id': '01MAX8W9379E3BY42XWMK001612', 'title': '新開單',
                 'state': 'open', 'updated_at': '2026-12-29T03:55:00Z'},
            ],
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        self.assertEqual(doc2['metrics']['m3']['stale'], 0)
        self.assertIn('指標3 超過兩小時沒人動：0 張', proc2.stdout)

    def test_nonfinite_or_overflow_activity_time_is_unreadable(self):
        # nonfinite-activity-time：時間戳轉換拒 NaN/inf、numeric overflow 當 unreadable。
        # running 任務 updated_at='NaN' 不得當作「無近期派工」證據（NaN 比較全 False，
        # 舊版會無聲算進 evidence 並結論 recent_dispatch=False、誤觸發指標 2）；
        # 超界整數（10**400）舊版 float() OverflowError 直接 crash。
        base_tasks = (
            [{'task_id': '01MAX8W9379E3BY42XWMK00170%d' % i,
              'title': '可派單%d' % i, 'state': 'open',
              'created_at': '2026-12-29T03:30:00Z',
              'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i * 5)}
             for i in range(5)])
        seats = [
            {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
            {'seat': SEAT_GLM, 'state': 'idle', 'engine': 'local'},
        ]

        def assert_recent_unreadable(proc):
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            m2_line = [line for line in proc.stdout.splitlines()
                       if line.startswith('指標2')][0]
            self.assertIn('30 分鐘內新派工：量不到', m2_line)
            self.assertNotIn('觸發', m2_line)
            doc = self.history()
            self.assertIsNone(doc['metrics']['m2']['recent_dispatch'])
            self.assertNotIn(2, [f['metric'] for f in doc['findings']])

        # ① 'NaN' 字串時間戳：unreadable，不得撐起 recent_dispatch=False 的結論
        fix = os.path.join(self.tmp, 'fix-nan-ts')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'nan-ts.json'), {
            'tasks': base_tasks + [
                {'task_id': '01MAX8W9379E3BY42XWMK001710', 'title': '執行中單',
                 'state': 'running', 'assignee': SEAT_A,
                 'created_at': '2026-12-28T20:00:00Z',
                 'updated_at': 'NaN'},
            ],
            'seats': seats,
        })
        assert_recent_unreadable(self.run_script(*self.fixture_args(fixture_dir=fix)))
        # ② 超界整數與 '1e400'（→inf）：unreadable 不 crash
        fix2 = os.path.join(self.tmp, 'fix-overflow-ts')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'overflow-ts.json'), {
            'tasks': base_tasks + [
                {'task_id': '01MAX8W9379E3BY42XWMK001720', 'title': '溢出單甲',
                 'state': 'running', 'assignee': SEAT_GLM,
                 'created_at': '2026-12-28T20:00:00Z',
                 'updated_at': 10 ** 400},          # 整數溢出 float() → 舊版 crash
                {'task_id': '01MAX8W9379E3BY42XWMK001721', 'title': '溢出單乙',
                 'state': 'running', 'assignee': SEAT_GLM,
                 'created_at': '2026-12-28T20:00:00Z',
                 'updated_at': '1e400'},             # 字串 → inf → 舊版當可讀時間
                {'task_id': '01MAX8W9379E3BY42XWMK001722', 'title': '溢出單丙',
                 'state': 'running', 'assignee': SEAT_GLM,
                 'created_at': '2026-12-28T20:00:00Z',
                 'updated_at': '0001-01-01T00:00:00'},  # 極端年份：時區轉換溢出 crash
            ],
            'seats': seats,
        })
        assert_recent_unreadable(self.run_script(*self.fixture_args(fixture_dir=fix2)))

    def test_malformed_nonempty_rows_are_unreadable_not_zero(self):
        # malformed-rows-as-empty：fixture merge 與列抽取保留「非空但無可讀記錄」
        # 與空清單的區別——tasks [null]／seats [null] → 報「量不到」而非 0
        fix = os.path.join(self.tmp, 'fix-malformed')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'malformed.json'), {
            'tasks': [None],
            'seats': [None],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('可派單 量不到', proc.stdout)
        self.assertIn('本機空路 量不到', proc.stdout)
        self.assertIn('指標3 超過兩小時沒人動：量不到', proc.stdout)
        self.assertIn('指標4 一小時內同席同查詢≥3：量不到', proc.stdout)
        self.assertNotIn('可派單 0 張', proc.stdout)
        self.assertNotIn('本機空路 0 條', proc.stdout)
        self.assertNotIn('指標3 超過兩小時沒人動：0 張', proc.stdout)
        doc = self.history()
        self.assertIsNone(doc['metrics']['m2']['dispatchable'])
        self.assertIsNone(doc['metrics']['m2']['idle_lanes'])
        self.assertIsNone(doc['metrics']['m3']['stale'])
        # live 路照樣：tasks [null] 的列抽取不得collapse成空清單報 0
        env = self.live_stub_env(
            [None], [{'seat': SEAT_A, 'state': 'idle', 'engine': 'local'}], None)
        proc2 = self.run_script('--dry-run', '--now-ms', str(NOW_MS),
                                '--state-dir', self.state, '--seat-prefix', PREFIX,
                                fleet=self.stub, extra_env=env)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertIn('可派單 量不到', proc2.stdout)
        self.assertIn('本機空路 1 條', proc2.stdout)   # seats 合法 → 照實算
        doc2 = self.history()
        self.assertIsNone(doc2['metrics']['m2']['dispatchable'])

    # --- codex 第三輪審查 5 條 MUST-FIX 的回歸題（先紅後綠） ---------------------

    def test_null_token_component_is_unreadable_not_subtotal(self):
        # null-token-component：present 但值為 null 的 token component 也算 present 且無效；
        # 無有效 explicit total 時該呼叫 unreadable，不得用殘缺 subtotal 算成可讀的 0.0%
        fix = os.path.join(self.tmp, 'fix-null-part')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'null-part.json'), {
            'usage': {SEAT_A: {'calls': [
                {'input_tokens': None, 'output_tokens': 200000},
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertIsNone(res['share'])   # 舊版：subtotal 200000 → 可讀的 0.0%
        self.assertEqual(res['calls'], 1)
        self.assertEqual(res['unknown_calls'], 1)
        self.assertNotIn('0.0%', proc.stdout)
        self.assertIn('指標1', proc.stdout)
        # 與可讀呼叫並存：null component 那筆不進分子分母（總量剛好 1000000）
        fix2 = os.path.join(self.tmp, 'fix-null-part-mixed')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'null-part-mixed.json'), {
            'usage': {SEAT_A: {'calls': [
                {'input_tokens': None, 'output_tokens': 200000},   # 無效→整筆 unreadable
                {'input_tokens': 150000, 'output_tokens': 100000},   # 250000 大呼叫
            ] + [{'input_tokens': 100000, 'output_tokens': 87500}
                 for _ in range(4)]}},   # 4×187500=750000 → 總量 1000000、占比 25%
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        res2 = doc2['metrics']['m1'][SEAT_A]
        self.assertAlmostEqual(res2['share'], 0.25, places=6)
        self.assertEqual(res2['total_tokens'], 1000000)   # 舊版：1200000（含 subtotal 200000）
        self.assertEqual(res2['unknown_calls'], 1)

    def test_invalid_total_alias_does_not_shadow_valid_candidate(self):
        # total-alias-shadowing：explicit total 候選逐一試到第一個有效數字為止，不停在
        # 第一個非空但無效的候選（total_tokens='bad' 不得遮蔽 tokens）；全無效才 fallback
        # 到 components。（200000 正好落在 >20萬 門檻上不計大呼叫，故用 300000 讓占比看得見）
        fix = os.path.join(self.tmp, 'fix-total-alias')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'total-alias.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': 'bad', 'tokens': 300000, 'output_tokens': 200000},
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertAlmostEqual(res['share'], 1.0, places=6)   # 舊版：0.0%（停在 'bad' 走 subtotal）
        self.assertEqual(res['big_calls'], 1)
        self.assertEqual(res['unknown_calls'], 0)
        self.assertIn('100.0%', proc.stdout)
        # 全部 explicit 候選都無效 → 才 fallback 到 components（250000 大呼叫）
        fix2 = os.path.join(self.tmp, 'fix-total-alias-fallback')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'total-alias-fallback.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': 'bad', 'tokens': 'nope', 'token_count': None,
                 'input_tokens': 150000, 'output_tokens': 100000},
            ]}},
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        res2 = self.history()['metrics']['m1'][SEAT_A]
        self.assertAlmostEqual(res2['share'], 1.0, places=6)
        self.assertEqual(res2['unknown_calls'], 0)

    def test_future_activity_does_not_mask_recent_dispatch(self):
        # future-activity-masking：指標 2 先用 now_ms 濾掉未來時間戳，再選最新 eligible
        # activity——running 單 started_at=03:55、updated_at=04:01（now=04:00）時，
        # 03:55 的近期派工證據不得被未來的 04:01 遮蔽（否則誤報「無近期派工」而觸發）
        fix = os.path.join(self.tmp, 'fix-future-activity')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'future-activity.json'), {
            'tasks': (
                [{'task_id': '01MAX8W9379E3BY42XWMK00120%d' % i,
                  'title': '可派單%d' % i, 'state': 'open',
                  'created_at': '2026-12-29T03:30:00Z',
                  'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i * 5)}
                 for i in range(5)]
                + [{'task_id': '01MAX8W9379E3BY42XWMK001210', 'title': '執行中單',
                    'state': 'running', 'assignee': SEAT_A,
                    'created_at': '2026-12-28T20:00:00Z',
                    'started_at': '2026-12-29T03:55:00Z',    # 5 分鐘前：派工證據
                    'updated_at': '2026-12-29T04:01:00Z'}]   # 未來（時鐘偏斜）：不得遮蔽 03:55
            ),
            'seats': [
                {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
                {'seat': SEAT_GLM, 'state': 'idle', 'engine': 'local'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        m2_line = [line for line in proc.stdout.splitlines()
                   if line.startswith('指標2')][0]
        self.assertIn('30 分鐘內新派工：有', m2_line)   # 舊版：無（04:01 被 >now 挡掉）
        self.assertNotIn('觸發', m2_line)
        doc = self.history()
        self.assertTrue(doc['metrics']['m2']['recent_dispatch'])
        self.assertNotIn(2, [f['metric'] for f in doc['findings']])

    def test_invalid_repeat_identity_is_not_a_group(self):
        # invalid-repeat-identity：指標 4 只收非空字串 requester／title；requester 讀不到
        # （false）時 fallback 到有效 assignee，不同 assignee 不得成一組假 repeat，
        # 也不得對 False 開單
        fix = os.path.join(self.tmp, 'fix-m4-bool')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'm4-bool.json'), {'tasks': [
            {'task_id': '01MAX8W9379E3BY42XWMK00130%d' % i, 'title': '查同一件事',
             'state': 'queued', 'requester': False,
             'assignee': seat, 'created_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10)}
            for i, seat in enumerate((SEAT_A, SEAT_GLM, SEAT_AP))
        ]})
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual(doc['metrics']['m4']['groups'], [])   # 舊版：三列都併成 seat='False'
        self.assertNotIn('False', [f['seat'] for f in doc['findings']])
        self.assertNotIn('False', [e['to'] for e in doc['would_open']])   # 不得對 False 開單
        self.assertNotIn('指標4 重複查詢', proc.stdout)   # 舊版：seat='False' 一組 3 次觸發
        # requester 與 assignee 都讀不到可用字串 → 該列跳過（不成組、也不撐可觀察性）
        fix2 = os.path.join(self.tmp, 'fix-m4-no-identity')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'm4-no-identity.json'), {'tasks': [
            {'task_id': '01MAX8W9379E3BY42XWMK00140%d' % i, 'title': '查同一件事',
             'state': 'queued', 'requester': False, 'assignee': {'id': 'lane-a'},
             'created_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10)}
            for i in range(3)
        ]})
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        self.assertEqual(doc2['metrics']['m4']['groups'], [])
        self.assertEqual(doc2['metrics']['m4']['unparsable_rows'], 3)
        self.assertNotIn('指標4 重複查詢', proc2.stdout)

    def test_unhashable_fixture_identifier_does_not_crash(self):
        # fixture-unhashable-identifier：fixture merge 只用 scalar 識別碼當 dict key；
        # 識別碼是 object／array 時改選其他可用 scalar（name），沒有就留該列匿名，
        # 不得 TypeError crash
        fix = os.path.join(self.tmp, 'fix-unhashable-ident')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'unhashable-ident.json'), {
            'seats': [
                {'seat': {'id': 'lane-a'}, 'name': 'lane-a',    # object 識別碼 → 用 name
                 'state': 'idle', 'engine': 'local'},
                {'seat': ['lane-b'],                           # array 識別碼、無其他 scalar → 匿名
                 'state': 'idle', 'engine': 'local'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)   # 舊版：TypeError
        self.assertNotIn('Traceback', proc.stderr)
        self.assertIn('本機空路 2 條', proc.stdout)   # 兩列都還在（一列有識別碼、一列匿名）
        doc = self.history()
        self.assertEqual(doc['metrics']['m2']['idle_lanes'], 2)

    # --- codex 第四輪審查 6 條 MUST-FIX 的回歸（先紅後綠） ------------------------

    def test_future_timestamps_do_not_mask_metric_evidence(self):
        # future-metric-evidence：指標 3 把 now_ms 傳給 row_activity_ms 濾掉未來時間戳
        # 再取最新活動——open 單 started_at=01:00、updated_at=04:01（now=04:00）：
        # 未來的 04:01 不得遮蔽過去 01:00 的證據（否則誤報 0 stale）；指標 4 試
        # 建立時間別名時跳過未來時間戳——03:40/03:50/04:01 三筆相同查詢不得提前觸發。
        fix = os.path.join(self.tmp, 'fix-future-evidence')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'future-evidence.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK001801', 'title': '時鐘偏斜單',
                 'state': 'open', 'started_at': '2026-12-29T01:00:00Z',
                 'updated_at': '2026-12-29T04:01:00Z'},   # 未來（時鐘偏斜）：不得遮蔽 01:00
            ],
            'seats': [],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        # 指標 3：最新可信活動是 01:00（3 小時前）→ 1 張滯單，不得報 0
        self.assertEqual(doc['metrics']['m3']['stale'], 1)
        self.assertEqual([f['metric'] for f in doc['findings']], [3])
        self.assertIn('指標3 超過兩小時沒人動：1 張', proc.stdout)
        # 指標 4：04:01 建立時間戳在未來 → 該列跳過，剩下 2 筆未達門檻
        fix2 = os.path.join(self.tmp, 'fix-future-m4')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'future-m4.json'), {'tasks': [
            {'task_id': '01MAX8W9379E3BY42XWMK00181%d' % i, 'title': '查同一件事',
             'state': 'queued', 'requester': SEAT_A, 'created_at': ts}
            for i, ts in enumerate(('2026-12-29T03:40:00Z', '2026-12-29T03:50:00Z',
                                    '2026-12-29T04:01:00Z'))   # 第三筆在未來
        ]})
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc.stderr)
        doc2 = self.history()
        self.assertEqual(doc2['metrics']['m4']['groups'], [])   # 舊版：3 筆在窗內 → 觸發
        self.assertEqual(doc2['metrics']['m4']['unparsable_rows'], 1)   # 未來建立 → 該列不可解析
        self.assertNotIn('指標4 重複查詢', proc2.stdout)

    def test_nonstring_state_does_not_shadow_valid_status(self):
        # state-alias-shadowing：task 與 lane 處理都取 STATE_KEYS 中第一個非空字串；
        # 非字串 state（false）不得遮蔽有效 status——seat state=false、status='busy'、
        # activity_at=03:58（now=04:00）→ 近期活動要被計入、指標 2 不得誤觸。
        fix = os.path.join(self.tmp, 'fix-state-shadow')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'state-shadow.json'), {
            'tasks': (
                [{'task_id': '01MAX8W9379E3BY42XWMK00190%d' % i,
                  'title': '可派單%d' % i, 'state': 'open',
                  'created_at': '2026-12-29T03:30:00Z',
                  'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i * 5)}
                 for i in range(5)]
                + [{'task_id': '01MAX8W9379E3BY42XWMK001910', 'title': '執行中單',
                    'state': 'running', 'assignee': SEAT_A,
                    'created_at': '2026-12-28T20:00:00Z',
                    'updated_at': '2026-12-29T03:00:00Z'}]   # 1 小時前：有證據但非近期
            ),
            'seats': [
                {'seat': SEAT_A, 'state': 'idle', 'engine': 'local'},
                {'seat': SEAT_GLM, 'state': 'idle', 'engine': 'local'},
                # 非字串 state=false 不得遮蔽 status='busy'：03:58 活動＝近期派工證據
                {'seat': PREFIX + 'bool-state-host', 'state': False,
                 'status': 'busy', 'activity_at': '2026-12-29T03:58:00Z'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        m2_line = [line for line in proc.stdout.splitlines()
                   if line.startswith('指標2')][0]
        self.assertIn('30 分鐘內新派工：有', m2_line)   # 舊版：無（False 遮蔽 busy）
        self.assertNotIn('觸發', m2_line)
        doc = self.history()
        self.assertTrue(doc['metrics']['m2']['recent_dispatch'])
        self.assertNotIn(2, [f['metric'] for f in doc['findings']])

    def test_cloud_lanes_are_not_counted_as_local_idle(self):
        # cloud-lane-miscount：計 idle lane 前檢查所有可讀 engine alias 的 nonlocal
        # 提示；generic alias（kind='lane'）不得遮蔽 engine_type='cloud'——兩條 idle
        # lane kind='lane'、engine_type='cloud' → local idle lane 數為 0、指標 2 不觸發。
        fix = os.path.join(self.tmp, 'fix-cloud-lanes')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'cloud-lanes.json'), {
            'tasks': [
                {'task_id': '01MAX8W9379E3BY42XWMK00200%d' % i,
                 'title': '可派單%d' % i, 'state': 'open',
                 'created_at': '2026-12-29T03:30:00Z',
                 'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i * 5)}
                for i in range(5)
            ],
            'seats': [
                {'seat': PREFIX + 'cloud-lane-1', 'state': 'idle',
                 'kind': 'lane', 'engine_type': 'cloud'},
                {'seat': PREFIX + 'cloud-lane-2', 'state': 'idle',
                 'kind': 'lane', 'engine_type': 'cloud'},
                # 舊忙碌席（1 小時前）：給指標 2「無近期派工」證據，
                # 讓空路計數的 bug 單獨決定觸發與否
                {'seat': PREFIX + 'old-busy', 'state': 'busy', 'engine': 'local',
                 'activity_at': '2026-12-29T03:00:00Z'},
            ],
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 5)
        self.assertEqual(doc['metrics']['m2']['idle_lanes'], 0)   # 舊版：2（kind='lane' 遮蔽 cloud）
        self.assertNotIn(2, [f['metric'] for f in doc['findings']])
        m2_line = [line for line in proc.stdout.splitlines()
                   if line.startswith('指標2')][0]
        self.assertNotIn('觸發', m2_line)

    def test_negative_and_huge_token_counts_are_safe(self):
        # invalid-token-arithmetic：拒負 token 計數——total_tokens 300000 與 -100000
        # 不得加總成 200000 讓占比 150%（負數走既有 unreadable-call fallback）；
        # token 累加用已驗證整數，兩個 1e308 浮點總量不得 OverflowError。
        fix = os.path.join(self.tmp, 'fix-negative-tokens')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'negative-tokens.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': 300000},
                {'total_tokens': -100000},   # 負數 → unreadable，不得進分子分母
            ]}},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix,
                                                  extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        res = doc['metrics']['m1'][SEAT_A]
        self.assertEqual(res['calls'], 2)
        self.assertEqual(res['unknown_calls'], 1)   # 負數走 unreadable fallback
        # 舊版：300000/(300000-100000)=150%；修後：只有 300000 可讀 → 100%
        self.assertAlmostEqual(res['share'], 1.0, places=6)
        self.assertNotIn('150.0%', proc.stdout)
        # 兩個 1e308：浮點累加溢出成 inf → int(inf) OverflowError 直接 crash
        fix2 = os.path.join(self.tmp, 'fix-huge-tokens')
        os.makedirs(fix2)
        write_json(os.path.join(fix2, 'huge-tokens.json'), {
            'usage': {SEAT_A: {'calls': [
                {'total_tokens': 1e308},
                {'total_tokens': 1e308},
            ]}},
        })
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix2,
                                                   extra=('--seat-prefix', PREFIX)))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        res2 = doc2['metrics']['m1'][SEAT_A]
        self.assertEqual(res2['unknown_calls'], 0)
        self.assertAlmostEqual(res2['share'], 1.0, places=6)
        self.assertNotIn('Traceback', proc2.stderr)

    def test_mixed_fixture_row_wrappers_merge_by_identifier(self):
        # mixed-fixture-sections：fixture merge 前先把受支援的 row wrapper 正規化，
        # 再以識別碼合併——第一 fixture tasks=[]、第二 fixture tasks.rows 五張 open
        # 單 → dispatchable 應為 5（saw_list 不得丟掉後續 snapshot 的記錄）。
        fix = os.path.join(self.tmp, 'fix-mixed-sections')
        os.makedirs(fix)
        write_json(os.path.join(fix, 'a-first.json'), {'tasks': [], 'seats': []})
        write_json(os.path.join(fix, 'b-second.json'), {
            'tasks': {'rows': [
                {'task_id': '01MAX8W9379E3BY42XWMK00210%d' % i,
                 'title': 'open單%d' % i, 'state': 'open',
                 'created_at': '2026-12-29T03:30:00Z',
                 'updated_at': '2026-12-29T03:%02d:00Z' % (30 + i)}
                for i in range(5)
            ]},
        })
        proc = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        doc = self.history()
        # 舊版：第一檔空清單（saw_list）吞掉第二檔的 tasks.rows → 0
        self.assertEqual(doc['metrics']['m2']['dispatchable'], 5)
        self.assertIn('可派單 5 張', proc.stdout)
        # 再以識別碼合併：第三檔是 list 形，同識別碼後檔蓋前檔、新識別碼併入 → 6 張
        write_json(os.path.join(fix, 'c-third.json'), {'tasks': [
            {'task_id': '01MAX8W9379E3BY42XWMK002100', 'title': 'open單0（蓋掉）',
             'state': 'open', 'created_at': '2026-12-29T03:30:00Z',
             'updated_at': '2026-12-29T03:30:00Z'},
            {'task_id': '01MAX8W9379E3BY42XWMK002105', 'title': 'open單5',
             'state': 'open', 'created_at': '2026-12-29T03:35:00Z',
             'updated_at': '2026-12-29T03:35:00Z'},
        ]})
        proc2 = self.run_script(*self.fixture_args(fixture_dir=fix))
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        doc2 = self.history()
        self.assertEqual(doc2['metrics']['m2']['dispatchable'], 6)

    def test_ambiguous_create_stops_further_creates(self):
        # ambiguous-create-cap：live 建立若 timeout 或回應成功但無可辨識 ID →
        # 結果不明（單可能已建），停止後續建立直到 task readback 對帳；每日上限
        # 計數不得只看有解析到 ID 的建立。場景：cap=3、第一張建立 timeout 未回
        # ID → 不得再建三張超上限。
        tasks = []
        for n, (seat, letter) in enumerate(((SEAT_AP, 'A'), (SEAT_A, 'B'),
                                            (SEAT_GLM, 'C'))):
            tasks += [
                {'task_id': '01MAX8W9379E3BY42XWMK0022%02d' % (n * 3 + i),
                 'title': '查事項%s' % letter, 'state': 'queued',
                 'requester': seat,
                 'created_at': '2026-12-29T03:%02d:00Z' % (10 + i * 10)}
                for i in range(3)
            ]
        usage = {SEAT_A: {'calls': [{'total_tokens': 300000}]}}   # 指標 1 → 第 4 張 finding
        # ① timeout：第一張建立逾時未回 ID（結果不明）→ 停止後續建立
        env = self.live_stub_env(tasks, [], usage, create_mode='timeout')
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--timeout', '1',
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(len(self.creates()), 1)   # 舊版：4 次嘗試，超上限
        doc = self.history()
        self.assertEqual(doc['opened'], [])
        self.assertTrue(any('結果不明' in e for e in doc['errors']), doc['errors'])
        # ② 成功但無可辨識單號：同樣結果不明 → 停止後續建立
        os.remove(self.create_log)   # 第二段独立計數
        env2 = self.live_stub_env(tasks, [], usage, create_mode='no-id')
        state2 = os.path.join(self.tmp, 'state-no-id')
        proc2 = self.run_script('--live', '--now-ms', str(NOW_MS),
                                '--state-dir', state2,
                                fleet=self.stub, extra_env=env2)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertEqual(len(self.creates()), 1)
        doc2 = self.history(state2)
        self.assertTrue(any('結果不明' in e for e in doc2['errors']), doc2['errors'])
        # ③ 上限計數含未解析到 ID 的建立：明確失敗（rc≠0）也計入上限
        #    → 4 張 findings 只嘗試 cap=3 次，第 4 張被上限擋
        os.remove(self.create_log)
        env3 = self.live_stub_env(tasks, [], usage, create_mode='fail')
        state3 = os.path.join(self.tmp, 'state-cap-fail')
        proc3 = self.run_script('--live', '--now-ms', str(NOW_MS),
                                '--state-dir', state3, '--seat-prefix', PREFIX,
                                fleet=self.stub, extra_env=env3)
        self.assertEqual(proc3.returncode, 1, proc3.stdout + proc3.stderr)
        self.assertEqual(len(self.creates()), 3)   # 舊版：4（失敗不計上限）
        self.assertIn('每日上限 3', proc3.stdout)
        # 反向對照補齊：STUB_CREATE_MODE='fail' 的 live 執行（有 finding）→
        # history opened 為空、errors 含「開單失敗」、結束碼 1（見上）
        doc3 = self.history(state3)
        self.assertEqual(doc3['opened'], [])
        self.assertTrue(any('開單失敗' in e for e in doc3['errors']), doc3['errors'])

    def test_spawn_error_create_is_ambiguous_and_stops(self):
        # spawn-ambiguity：AUTOPILOT_FLEET_BIN 指向的路徑在 dispatch 時已不存在
        # （stub 取數最後一步 tasks 後自刪）→ OSError 亦為結果不明：
        # history errors 含「建立結果不明」、後續 finding 被跳過、只留一筆 unresolved
        tasks, seats, usage = self.four_finding_snapshot()
        env = dict(self.live_stub_env(tasks, seats, usage),
                   STUB_VANISH_AFTER_TASKS='1')
        proc = self.run_script('--live', '--now-ms', str(NOW_MS),
                               '--state-dir', self.state, '--ticket-to', SEAT_AP,
                               fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertFalse(os.path.exists(self.stub))  # dispatch spawn 前路徑已不存在
        doc = self.history()
        self.assertGreaterEqual(len(doc['findings']), 2)
        self.assertEqual(doc['opened'], [])
        self.assertEqual(self.creates(), [])
        self.assertTrue(any('建立結果不明' in e for e in doc['errors']), doc['errors'])
        self.assertEqual(len(self.unresolved()), 1)
        self.assertTrue(any(s['reason'].startswith('建立結果不明')
                            for s in doc['skipped_dedup']), doc['skipped_dedup'])

    def test_ambiguous_create_persists_until_readback_reconciles(self):
        # 跨次持久化：run 1 建立逾時（結果不明）→ 未對帳帳目寫進 history 的
        # unresolved；run 2 回讀未見該單 → 擋住本次建立；run 3 回讀見單 →
        # 對帳清除、恢復建立，且該單計入每日上限（上限 3 只剩 2 個名額）。
        tasks, seats, usage = self.four_finding_snapshot()
        base = ('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                '--ticket-to', SEAT_AP, '--timeout', '1')
        # ① run 1：第一張建立逾時 → 停止後續建立；unresolved 持久化到 history
        env = self.live_stub_env(tasks, seats, usage, create_mode='timeout')
        proc = self.run_script(*base, fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(len(self.creates()), 1)
        doc = self.history()
        self.assertEqual(doc['opened'], [])
        self.assertEqual(len(doc.get('unresolved', [])), 1, doc.get('unresolved'))
        entry = doc['unresolved'][0]
        self.assertIn('指標1', entry['title'])
        self.assertEqual(entry['seat'], SEAT_A)
        t1 = entry['title']
        # ② run 2：回讀未見該單 → 未對帳 → 擋住本次建立（一次 create 都不試）
        env2 = self.live_stub_env(tasks, seats, usage)
        proc2 = self.run_script(*base, fleet=self.stub, extra_env=env2)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertEqual(len(self.creates()), 1)   # 修復前：這裡會再建 3 張超上限
        doc2 = self.history()
        self.assertEqual([e['title'] for e in doc2['unresolved']], [t1])
        self.assertTrue(any('未對帳' in e for e in doc2['errors']), doc2['errors'])
        # ③ run 3：回讀見單 → 對帳清除、恢復建立；該單計入上限 → 只再開 2 張
        tasks3 = tasks + [{'task_id': '01MAX8W9379E3BY42XWMK002301',
                           'title': t1, 'state': 'queued', 'requester': SEAT_A,
                           'created_at': '2026-12-29T02:00:00Z',
                           'updated_at': '2026-12-29T02:00:00Z'}]
        env3 = self.live_stub_env(tasks3, seats, usage)
        proc3 = self.run_script(*base, fleet=self.stub, extra_env=env3)
        self.assertEqual(proc3.returncode, 0, proc3.stdout + proc3.stderr)
        doc3 = self.history()
        self.assertEqual(doc3.get('unresolved'), [], doc3.get('unresolved'))   # 對帳到單：清除
        self.assertEqual(len(doc3['opened']), 2)         # 上限 3 − 已對帳 1 = 2
        self.assertEqual(len(self.creates()), 3)

    def test_unresolved_survives_midnight_until_readback_reconciles(self):
        # unresolved-cross-day：結果不明建立的帳本不得按日期分檔。① 午夜前
        # （本地 2026-12-29 23:50）建立逾時 → 帳本進日期無關的 unresolved.json；
        # ② 午夜後（2026-12-30 04:00）回讀未見該單 → 仍擋住建立（修復前：新日期
        # history 沒帳本 → 又建 3 張超上限）；③ 回讀見同（指標,席）對的單 →
        # 對帳清除、恢復建立，該單計入上限（3 只剩 2 個名額）。
        tasks, seats, usage = self.four_finding_snapshot()
        fmt = '%Y-%m-%d %H:%M:%S'
        d1_ms = int(time.mktime(time.strptime('2026-12-29 23:50:00', fmt)) * 1000)
        d2_ms = int(time.mktime(time.strptime('2026-12-30 04:00:00', fmt)) * 1000)
        date1 = time.strftime('%Y-%m-%d', time.localtime(d1_ms / 1000.0))
        date2 = time.strftime('%Y-%m-%d', time.localtime(d2_ms / 1000.0))
        self.assertNotEqual(date1, date2)   # 跨日前提成立
        base = ('--live', '--state-dir', self.state, '--ticket-to', SEAT_AP, '--timeout', '1')
        # ① 午夜前：第一張建立逾時（結果不明）→ 停止後續建立
        env = self.live_stub_env(tasks, seats, usage, create_mode='timeout')
        proc = self.run_script(*base, '--now-ms', str(d1_ms), fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(len(self.creates()), 1)
        doc1 = self.history(date=date1)
        self.assertEqual(len(doc1['unresolved']), 1)
        entry = doc1['unresolved'][0]
        t1 = entry['title']
        self.assertIn('指標1', t1)
        self.assertEqual(entry['seat'], SEAT_A)
        # ② 午夜後：回讀未見該單 → 仍擋住本次建立（修復前會再建 3 張超上限）
        env2 = self.live_stub_env(tasks, seats, usage)
        proc2 = self.run_script(*base, '--now-ms', str(d2_ms), fleet=self.stub, extra_env=env2)
        self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
        self.assertEqual(len(self.creates()), 1)   # 一次 create 都不試
        doc2 = self.history(date=date2)
        self.assertEqual([e['title'] for e in doc2['unresolved']], [t1])
        self.assertTrue(any('未對帳' in e for e in doc2['errors']), doc2['errors'])
        self.assertEqual(self.unresolved(), [entry])   # 日期無關帳本跨日持久
        # ③ 對帳：回讀見同（指標,席）對的今日單 → 清除、恢復建立；該單計入上限 3
        recon_title = ('[seat-waste %s] 指標1 大呼叫占比過高：%s 25.0%%'
                       '（>20 萬 token，門檻 >10%%）' % (date2, SEAT_A))
        tasks3 = tasks + [{'task_id': '01MAX8W9379E3BY42XWMK002401', 'title': recon_title,
                           'requester': SEAT_A, 'created_at': '2026-12-29T19:30:00Z',
                           'state': 'queued', 'updated_at': '2026-12-29T19:30:00Z'}]
        env3 = self.live_stub_env(tasks3, seats, usage)
        proc3 = self.run_script(*base, '--now-ms', str(d2_ms), fleet=self.stub, extra_env=env3)
        self.assertEqual(proc3.returncode, 0, proc3.stdout + proc3.stderr)
        self.assertEqual(self.unresolved(), [])   # 對帳到單：清除
        doc3 = self.history(date=date2)
        self.assertEqual(doc3['unresolved'], [])
        self.assertEqual(len(doc3['opened']), 2)   # 上限 3 − 已對帳 1 = 2
        self.assertEqual(len(self.creates()), 3)

    def test_legacy_history_unresolved_migrates_then_blocks_create(self):
        # legacy-unresolved-lost：升級前按日期分檔 history 的未對帳條目，升級後首次
        # 執行先遷入日期無關 ledger 再擋住建立（修復前：ledger 缺失被視為空 → 超建）。
        tasks, seats, usage = self.four_finding_snapshot()
        legacy = {'metric': 1, 'seat': SEAT_A, 'to': SEAT_AP, 'why': 'timeout',
                  'title': '[seat-waste 2026-12-28] 指標1 大呼叫占比過高：%s 25.0%%（>20 萬 token，門檻 >10%%）' % SEAT_A}
        hist = os.path.join(self.state, 'history')
        os.makedirs(hist, exist_ok=True)
        write_json(os.path.join(hist, '2026-12-28.json'),
                   {'schema': 'seat-waste-daily/1', 'date': '2026-12-28',
                    'opened': [], 'unresolved': [legacy]})
        self.assertFalse(os.path.exists(os.path.join(self.state, 'unresolved.json')))
        env = self.live_stub_env(tasks, seats, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                               '--ticket-to', SEAT_AP, '--timeout', '1', fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])               # 遷移後擋住：零建立
        self.assertEqual(self.unresolved(), [legacy])      # 舊帳已遷入，未覆寫成空
        doc = self.history()
        self.assertTrue(any('未對帳' in e for e in doc['errors']), doc['errors'])

    def test_invalid_unresolved_ledger_blocks_create_and_not_overwritten(self):
        # unresolved-read-fails-open：ledger JSON 無效 → fail-closed 停在建立之前、
        # 不覆寫 ledger（修復前：只記錄錯誤 → 又建超上限，且把無效檔覆寫成空）。
        tasks, seats, usage = self.four_finding_snapshot()
        os.makedirs(self.state, exist_ok=True)
        bad = '{invalid json'
        with open(os.path.join(self.state, 'unresolved.json'), 'w', encoding='utf-8') as handle:
            handle.write(bad)
        env = self.live_stub_env(tasks, seats, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                               '--ticket-to', SEAT_AP, '--timeout', '1', fleet=self.stub, extra_env=env)
        self.assertEqual(self.creates(), [])               # fail-closed：零建立
        with open(os.path.join(self.state, 'unresolved.json'), encoding='utf-8') as handle:
            self.assertEqual(handle.read(), bad)           # 未覆寫：原封不動
        doc = self.history()
        self.assertTrue(any('讀不到' in e for e in doc['errors']), doc['errors'])

    def test_unreadable_history_file_fails_migration_before_ledger_write(self):
        # migration-read-fails-open：既有 history 檔讀不到 → 遷移報錯並在寫 ledger
        # 之前停下：不寫帳本、擋住建立（修復前：跳過該檔 → 寫不完整 ledger → 超建）。
        # 讀取失敗用「檔名建成目錄」模擬，不用 chmod 000：root／CAP_DAC_OVERRIDE
        # 下 000 檔仍可讀，遷學會成功而測試失敗；開目錄必拋 OSError，與身分無關。
        tasks, seats, usage = self.four_finding_snapshot()
        hist = os.path.join(self.state, 'history')
        os.makedirs(hist, exist_ok=True)
        # 舊檔日期用 2026-01-01：NOW_MS（2026-12-29T04:00Z）在任何時區的
        # local date 都落在 12-28/12-29，永不撞上當日 history 輸出檔名。
        unreadable = os.path.join(hist, '2026-01-01.json')
        os.makedirs(unreadable)
        with self.assertRaises(OSError):   # 前提自證：這條路徑真的讀不到
            with open(unreadable, encoding='utf-8'):
                pass
        env = self.live_stub_env(tasks, seats, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                               '--ticket-to', SEAT_AP, '--timeout', '1', fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])    # 建立被擋：零建立
        self.assertFalse(os.path.exists(os.path.join(self.state, 'unresolved.json')))
        doc = self.history()
        self.assertTrue(any('遷移' in e for e in doc['errors']), doc['errors'])

    def test_invalid_json_history_file_fails_migration_before_ledger_write(self):
        # migration-read-fails-open：history 檔 JSON 無效 → 遷移報錯並在寫 ledger
        # 之前停下：不寫帳本、擋住建立（修復前：ValueError 被跳過 → 不完整 ledger）。
        tasks, seats, usage = self.four_finding_snapshot()
        hist = os.path.join(self.state, 'history')
        os.makedirs(hist, exist_ok=True)
        with open(os.path.join(hist, '2026-12-28.json'), 'w', encoding='utf-8') as handle:
            handle.write('{invalid json')
        env = self.live_stub_env(tasks, seats, usage)
        proc = self.run_script('--live', '--now-ms', str(NOW_MS), '--state-dir', self.state,
                               '--ticket-to', SEAT_AP, '--timeout', '1', fleet=self.stub, extra_env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.creates(), [])    # 建立被擋：零建立
        self.assertFalse(os.path.exists(os.path.join(self.state, 'unresolved.json')))
        doc = self.history()
        self.assertTrue(any('遷移' in e for e in doc['errors']), doc['errors'])


class SessionLookupTest(unittest.TestCase):
    """session 檔發現（Fleet-Task: 01MB169H4F7048052TKKSTDSB5）：登記 cwd 與
    實際 cwd 不一致（fleet-glm 2026-12-29 整席「目前 session 檔不存在或不可讀」）
    時，session 檔在 seats.tsv 實際 cwd 的編碼目錄，編碼登記 cwd 會 miss。"""

    SID = 'c62f5148-8cb4-4a99-bbf4-093d9b8f98af'
    REG_CWD = '/srv/example/projects/fleet'
    ACT_CWD = '/fast/example/fleet-co'

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='seat-waste-session-')
        self.addCleanup(shutil.rmtree, self.tmp, True)
        import importlib.util
        spec = importlib.util.spec_from_file_location('seat_waste_daily', SCRIPT)
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)
        self.config_dir = os.path.join(self.tmp, 'cfg')
        self.projects = os.path.join(self.config_dir, 'projects')
        os.makedirs(self.projects)

    def plant(self, cwd):
        path = os.path.join(self.projects, self.mod.encode_project_dir(cwd),
                            self.SID + '.jsonl')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('{}\n')
        return path

    def test_encoded_registered_cwd_hit(self):
        planted = self.plant(self.REG_CWD)
        self.assertEqual(self.mod.find_session_file(self.config_dir, self.SID,
                                                    self.REG_CWD), planted)

    def test_session_in_actual_cwd_outside_encoded_registered_path(self):
        # 反向對照：只查登記 cwd 編碼目錄時 miss；全目錄掃描要找到實際 cwd 的檔。
        planted = self.plant(self.ACT_CWD)
        self.assertEqual(self.mod.find_session_file(self.config_dir, self.SID,
                                                    self.REG_CWD), planted)
        ok, value = self.mod.session_source_status(self.config_dir, self.SID,
                                                   self.REG_CWD)
        self.assertTrue(ok)
        self.assertEqual(value, planted)

    def test_missing_session_reports_unreadable_not_zero(self):
        self.assertIsNone(self.mod.find_session_file(self.config_dir, self.SID,
                                                     self.REG_CWD))
        ok, value = self.mod.session_source_status(self.config_dir, self.SID,
                                                   self.REG_CWD)
        self.assertFalse(ok)
        self.assertEqual(value, '讀不到')

    def test_invalid_session_id_is_unreadable(self):
        self.plant(self.REG_CWD)
        self.assertIsNone(self.mod.find_session_file(self.config_dir, 'not-a-uuid',
                                                     self.REG_CWD))

    def _probe_stub(self, config_doc):
        stub = os.path.join(self.tmp, 'fleet-probe-stub')
        src = ('#!/usr/bin/env python3\nimport json, sys\n'
               f'if sys.argv[1:4] == ["seat", "config", "show"]:\n'
               f'    sys.stdout.write(json.dumps({config_doc!r}, ensure_ascii=False))\n'
               '    sys.exit(0)\n'
               'sys.exit(1)\n')
        with open(stub, 'w', encoding='utf-8') as handle:
            handle.write(src)
        os.chmod(stub, 0o755)
        return stub

    def _run_probe(self, stub, seat='cookys/example-host/fleet-glm--claude'):
        env = dict(os.environ)
        env['AUTOPILOT_FLEET_BIN'] = stub
        proc = subprocess.run([sys.executable, SCRIPT, '--probe-session', seat],
                              capture_output=True, text=True, env=env, timeout=30)
        return proc, json.loads(proc.stdout)

    def test_probe_session_finds_file_in_actual_cwd(self):
        self.plant(self.ACT_CWD)
        doc = {'registered': {'cwd': self.REG_CWD},
               'live': {'config_dir': self.config_dir, 'session_id': self.SID}}
        proc, report = self._run_probe(self._probe_stub(doc))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(report['狀態'], 'ok')
        self.assertTrue(report['路徑'].endswith(self.SID + '.jsonl'))

    def test_probe_session_missing_prints_unreadable(self):
        doc = {'registered': {'cwd': self.REG_CWD},
               'live': {'config_dir': self.config_dir, 'session_id': self.SID}}
        proc, report = self._run_probe(self._probe_stub(doc))
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(report['狀態'], '讀不到')
        self.assertIsNone(report['路徑'])


if __name__ == '__main__':
    unittest.main(verbosity=2)