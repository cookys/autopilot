# panrows1-1227 — 右側 dock 面板的待決頁收不到實際列數

Fleet 01MATMY1ZQFHEPKPPYBEDJZ8K7。操作員的右側 dock 面板（約 93 欄 × 40 列、18 張待決卡）只畫出少數幾張卡，下半部空著；`decidePage.render` 用 `size.rows=11, box:true` 重現「5 張 + 下面還有 13 張」，用 `size.rows=40` 重現「8 張、下面約 18 空列」。

## 結論（先講）

dock 面板的待決頁**每一列畫法都正確地取用 host 給的 `scroll.bodyRows`**，程式在 host 給 40 的狀態下**算不出 11**。會「收到比實際少很多的列」只有兩個來源，加一個確定的畫法缺陷：

1. **首畫沒有 `scroll` 時的 `?? 24` fallback**（唯一的程式自注入值）——`register.ts:3878`（改動後的行號； Pane 呼叫的 `rows:` 參數）：
   `rows: boxRows ?? frameHeight(e.props.scroll?.bodyRows ?? 24, e.props.placement)`。
   host 的 dock 面板首畫可能不帶 `scroll`，這時頁面拿 24 列畫，而不是 dock 的實際高度；host 下一次 `ui.render` 帶上 `scroll` 就跟回真實列數（每一畫都重新讀 `e.props`，沒有快取）。24 不是 11，但它讓首畫的面板「看起來收到很少列」。
2. **band（AbovePrompt）的 box 路徑**（`register.ts:3470` 附近：`paneTree($, e, false, height, rows)`，`height = Math.max(0, rows - 1)`，`rows = e.props.maxRows`）——操作員用 `box:true, size.rows=11` 重現的「5 張 + 下面還有 13 張」就是這條路徑：`renderBoxCompactList` 在 rows≈11 時 room=7、listCap=5、hint 13 張。band 的 `maxRows` 最多半個終端高，與 dock 面板無關，**不得混算**。
3. **確定的畫法缺陷（本單修掉）**：dock 的 `pendingBody`（`pages/decide.ts:888`）用**固定 8** 當清單列數上界——`Math.min(cards.length, 8, floor(room/2)-1)`。host 給足 40 列時 room≈36，清單也只畫 8 張，剩下的列全空（「8 張、下面約 18 空列」的重現）。即使 row 數完全正確，面板看起來仍然是空的。

`frameHeight`（`pages/frame.ts:46`）只是 `Math.max(0, available)`，`pages/pane.tsx` 的非 box 分支直接 `<Box height={frame.rows}>`（line 341）；pane.tsx 的 shrink 邏輯（lines 366–375）只作用於 box 分支。`decideMaxRows`（`register.ts:2308`）只用於 band 的鍵路徑，從未進 dock 頁的 `size.rows`（dock 呼叫傳 `boxMaxRows=null`，tree ctx 沒有 `maxRows`）。

## 修法

- `pendingBody` 不再用固定 8：先量出**目前卡完整需要的列數**（標題、背景、選項、備註，以目前寬度 wrap 後的 `boxOpen` 列數），清單拿**剩下的列**；清單下限 = 舊式子的值（含固定 8），即清單永遠不比改前少。卡長到吃掉剩餘列（清單會低於下限）時，**清單與卡各半**，卡在自己的視窗內滾動——長清單不能擠掉卡的完整內容與送出列（送出列在 body 外，frameRows 固定放在 footer 上）。
- `register.ts` 的 `rows:` 參數加註解把上述契約寫死：dock 的列數就是 host 的 `scroll.bodyRows`，每畫重讀、host 增大下一畫跟隨；`?? 24` 只在 host 尚未給 `scroll` 的首畫生效。
- 測試：`mods/live/pages/panrows1227.test.ts`（40 列/18 張全見；24 列清單與卡同在；長背景卡各半並寫出剩餘列數；3 張不多畫空列；游標在最後一張仍見；以及用 mods/live 的 fake host 掛 dock 面板：`scroll.bodyRows=40` 畫出約 40 列、非 11 也非 24；host 先無 `scroll` 後給 40，第二畫跟隨）。
- 改紅的既有斷言：`mods/live/pending-scroll.test.ts` 的 8 列視窗斷言（120×22、21 張）——視窗從 8 變 9（`a:1 b:8 n:21`→`a:1 b:9 n:21`、`more_down n:13`→`n:12` 等），原因：清單下限雖仍是 8，但「卡拿全高、清單拿剩餘」在該尺寸下給清單 9 列。

## 真機要查的數（若面板仍只有 5 張）

程式端排除後，剩下的是 **host 到底送了多少**：

1. 設 `AUTOPILOT_MODS_PANE_PROBE=<檔案>`：每次 dock 渲染一列 JSON，看 `bodyRows`（host 送的值）、`renderedRows`（實際畫的列數）、`termRows`。小渲染的 `bodyRows` 若是 11–17 → host 真的送了小值（首畫/resize 中）；`null` → 是 `?? 24` fallback；與 `termRows` 對比可知 dock 佔終端的比例。
2. `<live base>/band-geometry.log`（`logBandGeometry`）的 `maxRows`：若看到的「5 張」面板其實是 band 的 box（rows = maxRows-1），這裡的 maxRows 會直接給出那個 11。
