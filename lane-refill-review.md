Fleet-Task: __FT__
Size: S
Base: __TIP__

# 初審 __S__

你是初審，不是作者。只讀程式、跑測試、寫一個檔，不改任何程式。工作目錄就在提交 __TIP__ 上；底版是 __B__。
這一版還沒有別家看過，測試一定要自己真的跑。
__PREV__

## 怎麼審
1. 看這一件的改動：git diff __B__ __TIP__。看全部差異。差異是空的或只新增說明檔，就判 DROP。同樣的修正若已經在 __DEV__ 裡（用 git show __DEV__:<檔名> 比），也判 DROP，理由寫已在底版。
2. 跑差異裡改到的測試檔（.sh 用 bash，.js 用 node --test 或 node）。沒有改到測試檔，就跑最相關的一支，並在理由寫明。
3. 逐項看：測試有沒有放寬或刪掉既有檢查；有沒有把失敗改成略過、把環境沒有某程式當成通過；錯誤路徑會不會變成放行；產品碼改動有沒有對應測試。
4. 只寫會真的出錯的事。寫得出「什麼輸入、現在得到什麼、應該得到什麼」才算要修；風格和猜測不寫。

## 產出
新增 __OUT__，用 tab 分欄，不要表頭：
第 1 列：VERDICT、SHIP 或 FIX 或 DROP、一句理由
第 2 列：TEST、實際跑的完整指令、結束碼（數字）、輸出最後一行原文
之後每個問題一列：FINDING、檔案:行號、那一行原文片段（照抄）、什麼輸入現在得到什麼應該得到什麼
判 FIX 至少要有一列 FINDING；判 SHIP 時測試結束碼要是 0。

## 驗收指令（要印 OK）
python3 -I - <<'PY'
import sys
rows=[l.rstrip("\n").split("\t") for l in open("__OUT__") if l.strip()];bad=[]
if len(rows)<2 or rows[0][0]!="VERDICT" or len(rows[0])<3 or rows[0][1] not in("SHIP","FIX","DROP"): bad.append("第1列")
elif rows[1][0]!="TEST" or len(rows[1])<4 or not rows[1][2].strip().isdigit(): bad.append("第2列")
else:
    v=rows[0][1]; f=rows[2:]
    if v=="FIX" and not f: bad.append("FIX 沒有問題列")
    if v=="SHIP" and rows[1][2].strip()!="0": bad.append("SHIP 但測試不是 0")
    for r in f:
        if len(r)<4 or r[0]!="FINDING": bad.append("問題列欄數"); continue
        p,_,n=r[1].rpartition(":")
        try:
            if not r[2].strip() or r[2].strip() not in open(p,errors="replace").read().split("\n")[int(n)-1]: bad.append("行對不上 "+r[1])
        except Exception: bad.append("讀不到 "+r[1])
print("FAIL "+"; ".join(bad) if bad else "OK"); sys.exit(bool(bad))
PY

## 交件
git add 那個檔，git commit。第一行寫「初審 __S__」，帶 Fleet-Task: __FT__。只准新增這一個檔。不連網，不讀設定目錄或登入檔。
