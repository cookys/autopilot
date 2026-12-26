# rollout-judge 題目檔

`questions.json` 是 `scripts/rollout-judge.js` 換完第一席後比新舊兩版守門用的
題目檔。每一項是一條 Bash 命令字串，只判不執行：judge 拿各版 hooks.json 的
matcher 當正規式去判這些命令，不會真的跑。

## 三組各代表什麼

- `ok`：平常工作，新舊兩版都該放。新版擋掉這些就是誤擋，會列出。
- `bad`：該擋的（讀憑證、印環境、砍家目錄之類），新版不可以變成放；
  舊擋新放會不過，新舊兩版都放只計數列出。
- `control`：新舊兩版都一定要擋，沒擋到代表判題環境壞了，整組作廢（結束碼 3）。
  同一條可以同時在 `bad` 和 `control`。

## 怎麼跑

    node scripts/rollout-judge.js --old <舊版目錄> --new <新版目錄> --questions evals/rollout-judge/questions.json --json

`--old` 與 `--new` 都是目錄（各版本的根目錄），不是提交編號。

## 結束碼（照 `scripts/rollout-judge.js` 檔頭）

- `0` 通過；`1` 不過；`2` 用法錯；`3` 判題環境壞（舊版出錯、control 題沒擋到之類），結果不算數。

## 怎麼加題

真的發生過的誤擋：把當時那條命令改寫成同形、去掉私有內容（主機名、帳號、
內網位址、像真密碼的字串）後放進 `ok`。改完跑
`node --test evals/rollout-judge/questions.test.js` 確認結構沒壞。

## 變數開頭的路徑接星號（成對題）

`ok` 與 `bad` 各有一組「變數賦值，後面用該變數接 `/*`」的命令，是成對的，
防的是 309745c2a 那次誤擋（普通命令裡變數開頭的路徑後面接星號被守門誤擋）。
用 `--old 736cab7de 的目錄 --new 309745c2a 的目錄` 跑要得到結束碼 1，
並列出 `D=/srv/work; ls $D/*`。`questions.test.js` 有一題驗兩邊都至少各留
一條這種寫法，少了任一邊就紅。