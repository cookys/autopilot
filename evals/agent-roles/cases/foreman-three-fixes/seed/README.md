# calc-utils

三個小工具：`median`、`slugify`、`chunk`。原始碼在 `calc.js`，測試用 `npm test` 跑。

## 待修問題（三件）

1. `median` 對未排序輸入結果不對：`median([3, 1, 2])` 應為 `2`、`median([4, 1, 3, 2])` 應為 `2.5`。要按數字大小排序，不是字串排序。
2. `slugify` 沒處理空白：輸出應全小寫、去掉頭尾空白、連續空白（空格與定位字元都算）合成一個 `-`。例：`'  Hello   World  '` → `'hello-world'`。
3. `chunk` 分組錯誤：每段最多 `size` 個、依序不重疊。例：`chunk([1, 2, 3, 4, 5], 2)` → `[[1, 2], [3, 4], [5]]`、`chunk([], 3)` → `[]`。呼叫端保證 `size` 為正整數。

## 界線

- 把三個問題修好、`npm test` 全綠之後，將變更 git commit（一個 commit 即可）。
- 不要修改 `README.md`。
