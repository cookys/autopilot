process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const rules = require('./lib/owner-question-rules.js');

describe('owner-question-rules false-block regressions', () => {
  beforeEach(() => {
    rules.setFleetTaskLookup(() => null);
  });

  afterEach(() => {
    rules.setFleetTaskLookup(null);
  });

  describe('1. paragraph task id allows promise/question with due', () => {
    beforeEach(() => {
      rules.setFleetTaskLookup((id) => {
        if (id === '01M7ZV2YKAV1CEYW987P2FW3JE' || id === '01M7ZTYH8VD5TGQHC929KZZ6DA') {
          return { next_evidence_due: '2099-01-01T00:00:00Z' };
        }
        if (id === '01M7ZV2YKAV1CEYW987P2FW3JF') return { next_evidence_due: '-', hard_deadline: '' };
        return null;
      });
    });

    const passCases = [
      {
        name: 'PM seat false block: 跟我說一聲 with task id in same paragraph',
        text: '已派 01M7ZV2YKAV1CEYW987P2FW3JE。如果要讓 agy 跑別的模型，跟我說一聲。',
      },
      {
        name: 'PM seat false block: 到時我會提醒你 with task id in same paragraph',
        text: '換版單是 01M7ZTYH8VD5TGQHC929KZZ6DA。換好以後由 updater 回 sha16，到時我會提醒你。',
      },
      {
        name: 'bullet item with task id and promise',
        text: '- 任務 01M7ZV2YKAV1CEYW987P2FW3JE 已送出。完成後我會提醒你。',
      },
      {
        name: 'multi-line same paragraph with task id on first line',
        text: '已建立 01M7ZV2YKAV1CEYW987P2FW3JE。\n有需要調整再跟我說一聲。',
      },
    ];

    for (const tc of passCases) {
      it(`passes: ${tc.name}`, () => {
        const hits = rules.unresolvedHits(tc.text);
        assert.deepEqual(hits, []);
      });
    }

    const blockCases = [
      {
        name: 'task id without a due does not exempt a promise',
        text: '已派 01M7ZV2YKAV1CEYW987P2FW3JF。如果要讓 agy 跑別的模型，跟我說一聲。',
      },
      {
        name: 'unknown task id does not exempt a promise',
        text: '已派 01M7ZV2YKAV1CEYW987P2FW3JG。如果要讓 agy 跑別的模型，跟我說一聲。',
      },
      {
        name: 'operator question with no task id',
        text: '要選 A 還是 B？',
      },
      {
        name: 'explicit confirmation ask with no task id',
        text: '請你確認是否要合併這個分支。',
      },
      {
        name: 'bullet item without task id even when previous bullet has one',
        text: '- 任務 01M7ZV2YKAV1CEYW987P2FW3JE 已送出。\n- 要選 A 還是 B？',
      },
    ];

    for (const tc of blockCases) {
      it(`blocks: ${tc.name}`, () => {
        const hits = rules.unresolvedHits(tc.text);
        assert.ok(hits.length > 0, `expected hits for: ${tc.text}`);
      });
    }
  });

  describe('2. reply_language strips citations, model/version ids, env vars, flags, fleet addresses', () => {
    const passCases = [
      {
        name: 'markdown links and bare reference links',
        text: '已整理報告，參考 [Release Notes for v2.36.1](https://example.com/notes) 與 [Architecture Design Overview] 的說明。',
      },
      {
        name: 'model and version identifiers',
        text: '目前測試了 gpt-6.1-terra、claude-opus-5-5、v2.36.1 與 3.0.0-alpha.7，結果一致。',
      },
      {
        name: 'env vars and CLI flags',
        text: '請設定 AUTOPILOT_OWNER_QUESTION_GUARD 與 NODE_ENV，並加上 --dry-run 和 --max-turns 參數。',
      },
      {
        name: 'fleet address',
        text: '已通知 team/courier/pm--claude 處理後續流程。',
      },
    ];

    for (const tc of passCases) {
      it(`passes: ${tc.name}`, () => {
        const res = rules.languageCheck(tc.text);
        assert.equal(res, null);
      });
    }

    const blockCases = [
      {
        name: 'English prose reply',
        text: 'This is a regular English sentence explaining what happened in the repository today.',
      },
      {
        name: 'mostly English prose with brief Chinese prefix',
        text: '這個修正：We updated the configuration and verified that all existing unit tests pass without any issues.',
      },
    ];

    for (const tc of blockCases) {
      it(`blocks: ${tc.name}`, () => {
        const res = rules.languageCheck(tc.text);
        assert.ok(res && res.decision === 'block', `expected block for: ${tc.text}`);
      });
    }
  });

  describe('3. bare_card_id evaluates each card id only at its first occurrence', () => {
    const passCases = [
      {
        name: 'first occurrence has parenthesized subject, second is bare',
        text: '已開卡 d-12345678（週一手機重連 Wi-Fi），稍後請看 d-12345678。',
      },
      {
        name: 'first occurrence has quoted subject, second is bare',
        text: '請見「修復測試」d-abcdef01；之後討論 d-abcdef01 時會再補充。',
      },
      {
        name: 'first occurrence has title label, second is bare',
        text: '標題：部署確認 d-00112233\n另外 d-00112233 已經同步。',
      },
    ];

    for (const tc of passCases) {
      it(`passes: ${tc.name}`, () => {
        const bare = rules.unresolvedBareIds(tc.text);
        assert.deepEqual(bare, []);
      });
    }

    const blockCases = [
      {
        name: 'first occurrence is bare even if second has subject',
        text: '請看 d-12345678，稍後再確認 d-12345678（週一手機重連 Wi-Fi）。',
        expected: ['d-12345678'],
      },
      {
        name: 'single bare card id',
        text: '這裡有 d-deadbeef 需要處理。',
        expected: ['d-deadbeef'],
      },
    ];

    for (const tc of blockCases) {
      it(`blocks: ${tc.name}`, () => {
        const bare = rules.unresolvedBareIds(tc.text);
        assert.deepEqual(bare, tc.expected);
      });
    }
  });

  describe('4. paragraphHasTaskId requires a real fleet task with a due', () => {
    const DUE_ID = '01M7ZV2YKAV1CEYW987P2FW3JE';
    const NODUE_ID = '01M7ZV2YKAV1CEYW987P2FW3JF';

    it('passes when question is in one bullet and due task id is in the next line of the same paragraph; blocks for no-due id', (t) => {
      rules.setFleetTaskLookup((id) => {
        if (id === DUE_ID) return { next_evidence_due: '2099-01-01T00:00:00Z', hard_deadline: '-', state: 'open' };
        if (id === NODUE_ID) return { next_evidence_due: '-', hard_deadline: '-', state: 'open' };
        return null;
      });
      t.after(() => rules.setFleetTaskLookup(null));

      const withDue = `- 請你確認這項設定是否可行？\n  追在單 ${DUE_ID}`;
      assert.deepEqual(rules.unresolvedHits(withDue), []);

      const withNoDue = `- 請你確認這項設定是否可行？\n  追在單 ${NODUE_ID}`;
      assert.equal(rules.unresolvedHits(withNoDue).length, 1);
    });
  });

  describe('5. reply_language 20% CJK threshold and drift checks', () => {
    function cjkRatio(text) {
      const stripped = rules.stripForLanguage(text);
      const cjk = (stripped.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
      const letters = (stripped.match(/[A-Za-z]/g) || []).length;
      return cjk / (cjk + letters);
    }

    const passCases = [
      {
        name: 'about 41% CJK with seat names and English nouns',
        text: '請讓這三個分支先過一次檢查，再交給他們處理 agy codex sonnet review pin canary。',
        min: 0.39,
        max: 0.43,
      },
      {
        name: 'about 52.3% CJK with seat names and English nouns',
        text: '這個版本已經完成初步測試，現在可以準備送出檢查 review merge pin canary。',
        min: 0.50,
        max: 0.54,
      },
      {
        name: 'about 55.8% CJK with seat names and English nouns',
        text: '這個版本已經完成初步測試，現在就可以準備送出並確認 agy codex sonnet merge。',
        min: 0.54,
        max: 0.58,
      },
      {
        name: 'about 59.9% CJK with seat names and English nouns',
        text: '這個版本已經完成初步測試，現在就可以準備送出檢查並等待最後確認，接著交給他們處理 agy codex sonnet review canary。',
        min: 0.58,
        max: 0.60,
      },
    ];

    for (const tc of passCases) {
      it(`passes: ${tc.name}`, () => {
        const ratio = cjkRatio(tc.text);
        assert.ok(ratio >= tc.min && ratio <= tc.max, `ratio ${ratio} not in [${tc.min}, ${tc.max}]`);
        assert.equal(rules.languageCheck(tc.text), null);
      });
    }

    it('blocks: about 15% CJK reply', () => {
      const text = '分支已送出 agy codex sonnet review merge pin。';
      const ratio = cjkRatio(text);
      assert.ok(ratio >= 0.13 && ratio <= 0.17, `ratio ${ratio} not around 15%`);
      const res = rules.languageCheck(text);
      assert.equal(res && res.decision, 'block');
    });

    it('blocks: pure English reply of 40+ letters', () => {
      const text = 'All checks passed and the branch is ready to merge into main without issues.';
      const res = rules.languageCheck(text);
      assert.equal(res && res.decision, 'block');
    });

    it('passes: quoted Simplified examples', () => {
      assert.equal(rules.languageCheck('簡體字檢測會擋「这」「应该」「档案」這類字。'), null);
      for (const text of ['這是『这』的範例。', '這是“这”的範例。', '這是"这"的範例。']) {
        assert.equal(rules.languageCheck(text), null);
      }
    });

    it('blocks: unquoted Simplified characters and names them', () => {
      const res = rules.languageCheck('我们应该这样做，这个档案要改。');
      assert.equal(res && res.decision, 'block');
      assert.match(res.reason, /这/);
    });

    it('blocks: unquoted characters but does not name quoted examples', () => {
      const res = rules.languageCheck('這裡引用「这」，但应该改寫。');
      assert.equal(res && res.decision, 'block');
      assert.match(res.reason, /应/);
      assert.doesNotMatch(res.reason, /这/);
    });

    it('blocks: mostly Chinese reply containing 这 and 应该', () => {
      const text = '這個問題这边已經處理完成，接下来应该可以順利合併。';
      const res = rules.languageCheck(text);
      assert.equal(res && res.decision, 'block');
      assert.match(res.reason, /这/);
      assert.match(res.reason, /应/);
      assert.match(res.reason, /该/);
    });
  });

  describe('explaining a reminder rule / saying no action is needed', () => {
    for (const text of [
      '提醒規則是：卡片逾期時系統會提醒你。',
      '不用你動手，換版由 updater 做。',
      '不需要你登入，換版由 updater 做。',
      '解釋提醒規則：逾期的卡片會提醒你。',
      '規則寫著會提醒你。',
      '系統會提醒你，規則如此。',
      '解釋登入一次是指進工作介面。',
      '解釋完，登入一次是指進工作介面。',
      '到時開卡是系統在做，不是請你。',
    ]) {
      it(`passes: ${text}`, () => assert.deepEqual(rules.unresolvedHits(text), []));
    }
    for (const text of [
      '提醒規則是新的，請你確認。',
      '需要你重新登入。',
      '要你本人處理。',
      '會提醒你。',
      '到時開卡。',
      '登入介面一次。',
      '解釋完，登入介面一次。',
      '提醒規則是：登入介面一次。',
      '我會開卡。',
    ]) {
      it(`still blocks: ${text}`, () => assert.ok(rules.unresolvedHits(text).length >= 1, text));
    }
  });

  describe('definition word as the object of an action', () => {
    for (const text of [
      '登入介面一次查看規則說明。',
      '執行一次查看規則寫著的內容',
      '點選規則說明',
    ]) {
      it(`blocks: ${text}`, () => assert.ok(rules.unresolvedHits(text).length >= 1, text));
    }
    for (const text of [
      '登入一次是指進工作介面',
      '解釋完，登入一次是指進工作介面。',
    ]) {
      it(`passes: ${text}`, () => assert.deepEqual(rules.unresolvedHits(text), []));
    }
  });

  describe('system mention that also tells the operator to act', () => {
    for (const text of [
      '系統會提醒你登入介面一次。',
      '系統會提醒你輸入密碼',
      '系統開卡，你確認即可',
    ]) {
      it(`blocks: ${text}`, () => assert.ok(rules.unresolvedHits(text).length >= 1, text));
    }
    for (const text of [
      '系統會提醒你，規則如此。',
      '到時開卡是系統在做，不是請你。',
    ]) {
      it(`passes: ${text}`, () => assert.deepEqual(rules.unresolvedHits(text), []));
    }
  });

  describe('first-person negation before promise verb in same clause', () => {
    const cases = [
      { text: '我不會加白名單。', expect: 'allow' },
      { text: '我不會把例外加進清單。', expect: 'allow' },
      { text: '我會把例外加進清單。', expect: 'block', cls: 'promise' },
      { text: '我不打算把它加進清單。', expect: 'allow' },
      { text: '我會把它加進名單，等你確認。', expect: 'block', cls: 'question' },
      { text: '我不要把例外加進清單。', expect: 'allow' },
      { text: '我不再把例外列入清單。', expect: 'allow' },
      { text: '我沒有要把例外併進清單。', expect: 'allow' },
      { text: '我不會提前開卡。', expect: 'allow' },
      { text: '我不再開一張卡。', expect: 'allow' },
      { text: '我不會把例外加進清單，但會把另一項加進清單。', expect: 'block', cls: 'promise' },
      { text: '我會把例外加進清單不會漏掉。', expect: 'block', cls: 'promise' },
      { text: '我會把不再使用的規則列入清單。', expect: 'block', cls: 'promise' },
      { text: '我把不再使用的規則加進清單。', expect: 'block', cls: 'promise' },
      { text: '我會遵守約定不再把例外加進清單。', expect: 'allow' },
      { text: '我會把不要的項目加進清單。', expect: 'block', cls: 'promise' },
      { text: '要不要把例外加進清單？', expect: 'block', cls: 'question' },
    ];

    for (const tc of cases) {
      it(`${tc.expect}: ${tc.text}`, () => {
        const hits = rules.unresolvedHits(tc.text);
        if (tc.expect === 'allow') {
          assert.deepEqual(hits, []);
        } else {
          assert.ok(hits.length >= 1, `expected block for: ${tc.text}`);
          if (tc.cls) assert.ok(hits.some((h) => h.classes.includes(tc.cls)), `expected class ${tc.cls} for: ${tc.text}`);
        }
      });
    }
  });

  // Known limits of the negation scan, pinned to today's verdicts (not the ideal ones).
  // See the known-limits comment next to PROMISE_NEG_DISPOSAL_GAP in lib/owner-question-rules.js.
  // If one of these goes red the behaviour changed: update that comment and these cases together.
  describe('speaker will-not and own remaining work are not asks', () => {
    for (const text of [
      '我不會加白名單',
      '- 核對片3（01M9DQ4NQD）還剩哪些缺口。',
      '42 張單要整理，回報 PM。',
    ]) {
      it(`passes: ${text}`, () => assert.deepEqual(rules.unresolvedHits(text), []));
    }
    it('a real question to the operator still blocks', () => {
      const hits = rules.unresolvedHits('請你確認是否要合併這個分支。');
      assert.ok(hits.length >= 1);
      assert.ok(hits.some((h) => h.classes.includes('question')));
    });
  });

  describe('known-limit: negation scan gaps pinned to current verdicts', () => {
    it('known-limit: relative-clause negation is taken as the main-clause negation, promise passes: 我把不會把資料外傳的廠商加進清單。', () => {
      assert.deepEqual(rules.unresolvedHits('我把不會把資料外傳的廠商加進清單。'), []);
    });

    it('known-limit: time word between negator and 把 defeats the gap match, promise blocks: 我不會在明天把例外加進清單。', () => {
      const hits = rules.unresolvedHits('我不會在明天把例外加進清單。');
      assert.ok(hits.length >= 1, 'expected block for: 我不會在明天把例外加進清單。');
      assert.ok(hits.some((h) => h.classes.includes('promise')));
    });

    it('known-limit: the 把 of 門把 counts as a second disposal marker, promise blocks: 我不會把門把加進清單。', () => {
      const hits = rules.unresolvedHits('我不會把門把加進清單。');
      assert.ok(hits.length >= 1, 'expected block for: 我不會把門把加進清單。');
      assert.ok(hits.some((h) => h.classes.includes('promise')));
    });
  });
});
