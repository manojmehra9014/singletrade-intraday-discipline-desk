# Deploy: free, 24x7, Oracle Cloud VM pe

Kharcha: **₹0**. Setup: ek VM banao, ek command chalao, `.env` bharo. Domain, HTTPS, firewall rules: kuch nahi chahiye.

```
Oracle VM (Ubuntu, Always Free)
  └─ systemd → server.ts (bot + dashboard) on 127.0.0.1:3000
Aapka laptop
  └─ SSH tunnel → http://localhost:3000
```

- Bot VM pe 24x7 chalta hai. Crash ya reboot hone par systemd khud restart karta hai.
- Dashboard internet pe khula nahi hai. Sirf aap SSH se dekh sakte ho, isliye password ya HTTPS ki zaroorat nahi.

**Sirf Oracle hi kyun?** Bot ko teen cheezein chahiye: hamesha on rehna (5 second ka loop), disk jo reset na ho (`data/` mein open position aur journal), aur fixed IP (Angel One orders sirf registered static IP se leta hai). Render, Koyeb jaise free plans so jaate hain aur disk reset karte hain. Vercel/Netlify serverless hain. Oracle Always Free teeno free mein deta hai.

Signup pe Oracle card maangta hai (sirf verification ke liye, Always Free mein charge nahi hota). Visa/Mastercard debit card chalega, RuPay nahi. **Card nahi hai?** PAPER ke liye VM ki zaroorat nahi: [Mac pe chalao](#card-nahi-hai-mac-pe-chalao-paper).

---

## 1. VM banao (10 min)

1. https://cloud.oracle.com pe account banao. **Home region: Mumbai ya Hyderabad.** Ye baad mein badal nahi sakta, aur free VM sirf home region mein milta hai.
2. **Compute → Instances → Create instance**:
   - Image: **Ubuntu 24.04**
   - Shape: **VM.Standard.A1.Flex** (1 OCPU, 6 GB). Agar "Out of capacity" aaye to **VM.Standard.E2.1.Micro** le lo, wo bhi free hai. Setup script 1 GB RAM wale VM ke liye swap khud bana deta hai.
   - SSH keys: **Save private key** dabao aur file sambhal ke rakho.
3. Instance ban jaane par **Public IP** note karo.
4. IP fixed karo (LIVE ke liye zaroori): Instance → **Attached VNICs** → VNIC → **IPv4 Addresses** → ephemeral IP ko **Reserved Public IP** mein badlo. Ye bhi free hai.

## 2. Ek command (5 min)

Laptop ke terminal se (Windows pe PowerShell mein bhi yahi chalega):

```bash
chmod 400 ~/Downloads/ssh-key-*.key        # Windows pe ye line chhod do
ssh -i ~/Downloads/ssh-key-*.key ubuntu@<VM-IP>
```

VM ke andar:

```bash
git clone https://github.com/manojmehra9014/singletrade-intraday-discipline-desk.git ~/singletrade
bash ~/singletrade/deploy/setup.sh
```

Script Node 22 install karta hai, app build karta hai, `.env` banata hai aur bot ko systemd service bana ke start kar deta hai. Dobara chalana safe hai.

## 3. `.env` bharo

```bash
nano ~/singletrade/.env
```

Sirf ye bharna hai, baaki default pe chhod do:

```
ANGEL_API_KEY=...
ANGEL_CLIENT_ID=...
ANGEL_PIN=...
ANGEL_TOTP_SECRET=...
AUTO_START=true
```

Save karo (`Ctrl+O`, `Enter`, `Ctrl+X`), phir:

```bash
sudo systemctl restart singletrade
```

`HOST=127.0.0.1` mat badlo.

## 4. Dashboard kholo

Laptop pe ek terminal mein ye chalate raho:

```bash
ssh -i ~/Downloads/ssh-key-*.key -N -L 3000:127.0.0.1:3000 ubuntu@<VM-IP>
```

Ab browser mein **http://localhost:3000** kholo. Terminal band karoge to dashboard band hoga, bot nahi. Bot VM pe chalta rehta hai.

**Phone se dekhna hai? (optional, free)** VM pe [Tailscale](https://tailscale.com) lagao:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up            # jo link aaye, use kholke login karo
sudo tailscale serve --bg 3000
```

Phone pe Tailscale app install karo, usi account se login karo, aur jo `https://...ts.net` URL dikhe wo kholo. Ye sirf aapke devices pe khulta hai. Extra safety ke liye `.env` mein `DESK_PASSWORD` bhi daal sakte ho.

Logs dekhne ke liye: `journalctl -u singletrade -f`

---

## Roz kya hota hai (apne aap)

| Time (IST) | Kya hota hai |
|---|---|
| 09:15 (Mon–Fri) | Bot khud arm hota hai: login, capital, rules check |
| 09:30–13:30 | Har minute scan hota hai, pehle valid setup pe entry |
| Position open ho tab | Har 15 second check: SL, half-book, trail, target |
| 15:10 | Square-off |

Agar aap **Stop** dabao ya koi rule block kare, toh bot us din dobara arm nahi hoga.

Bot IST khud UTC se calculate karta hai, isliye VM ka timezone badalne ki zaroorat nahi hai.

## Update

```bash
cd ~/singletrade && git pull && bash deploy/setup.sh
```

**Market hours (09:15–15:30) mein restart mat karo.**

## Backup

`data/` VM ki disk pe rehta hai, deploy se reset nahi hota. Phir bhi hafte mein ek baar backup lo:

```bash
scp -i ~/Downloads/ssh-key-*.key -r ubuntu@<VM-IP>:~/singletrade/data ./singletrade-backup
```

Ya dashboard ke Journal tab se CSV download kar lo. Oracle console mein **Boot Volume → Backups** bhi le sakte ho.

---

## FAQ

**Oracle mera free VM band kar dega?**
Always Free account mein agar 7 din tak VM ka CPU, network aur memory use 20% se kam rahe, to Oracle use idle maan ke reclaim kar sakta hai. Ye bot halka hai, isliye aisa ho sakta hai. Bachne ke liye account ko **Pay As You Go** pe upgrade karo. Always Free limits ke andar raho to bill phir bhi $0 aata hai, aur PAYG instances reclaim nahi hote. Bas PAYG pe koi aisa resource mat banana jispe "Always Free" ka tag na ho.

**VM ka port 3000 internet pe kyun nahi kholte?**
Dashboard se LIVE orders lag sakte hain. SSH tunnel ya Tailscale se sirf aap pahunch sakte ho, aur koi port ya password sambhalna nahi padta.

**Vercel/Netlify pe bot kyun nahi chal sakta?**
Wo serverless hain. Function thodi der chalta hai aur band ho jaata hai, disk reset ho jaati hai, aur static IP nahi milta. Bot ko 24x7 loop chahiye.

---

## Card nahi hai? Mac pe chalao (PAPER)

PAPER mode koi real order nahi bhejta, isliye static IP ki zaroorat nahi (Angel One sirf orders pe IP check karta hai). Jab tak 30 paper trades poore nahi hote, aapka Mac kaafi hai.

**Ek baar setup:**

1. Node 22 install karo: https://nodejs.org se LTS installer, ya `brew install node@22`.
2. Terminal mein:

   ```bash
   git clone https://github.com/manojmehra9014/singletrade-intraday-discipline-desk.git ~/singletrade
   cd ~/singletrade
   npm install
   cp .env.example .env
   open -e .env
   ```

3. `.env` mein ye bharo:

   ```
   ANGEL_API_KEY=...
   ANGEL_CLIENT_ID=...
   ANGEL_PIN=...
   ANGEL_TOTP_SECRET=...
   AUTO_START=true
   PAPER_CAPITAL=200000
   ```

   Keys free hain: smartapi.angelone.in pe app banao (API key), Client ID aur PIN aapka Angel One login hai, TOTP secret SmartAPI pe TOTP enable karne par milta hai (QR ke neeche wala text). `PAPER_CAPITAL` ki wajah se Angel account mein ₹0 ho tab bhi PAPER chalega.

4. Build: `npm run build`

**Roz (Mon–Fri), 09:15 se pehle:**

```bash
cd ~/singletrade && caffeinate -i npm start
```

Browser mein **http://localhost:3000** kholo. Bot 09:15 pe khud arm hota hai, din mein ek trade karta hai, 15:10 tak square-off. 15:30 ke baad Terminal mein `Ctrl+C` se band kar do.

- `caffeinate -i` Mac ko sone nahi deta. **Lid khula rakho** aur charger lagao: lid band karne pe Mac phir bhi so jaata hai.
- Kisi din Mac band raha to bot bas us din trade nahi karega. PAPER mein isse kuch nuksaan nahi.
- Position open ho aur bot band ho jaye: usi din dobara start karo to bot position wahin se sambhal leta hai. Agle din start kiya to wo last LTP pe band hokar journal ho jaati hai.
- `data/` folder mein journal aur state hai. Use delete mat karo.
- Update: `git pull && npm install && npm run build`, market hours ke baad.

**LIVE ke liye** fixed IP wala server chahiye (Oracle VM, ya koi VPS jo UPI leta ho; `deploy/setup.sh` kisi bhi Ubuntu server pe chalta hai). Ghar ka IP aksar badalta rehta hai, isliye Mac LIVE ke liye theek nahi, jab tak ISP se static IP na liya ho.

---

## LIVE se pehle

LIVE tab tak lock rehta hai jab tak **Rules & Safety** page pe har gate hara (✓) na ho. Ye gates har baar bot arm hone pe dobara check hote hain. Poori list aur reason `AUDIT.md` mein hai.

1. **Order types:** Angel One ke 1 April 2026 wale notice ke hisaab se algo mein MARKET/IOC orders allowed nahi ho sakte. Bot exit ke liye MARKET aur SL ke liye STOPLOSS_MARKET use karta hai. **Pehle Angel One se confirm karo**, warna exits fail ho sakte hain. Confirm hone ke baad hi `.env` mein `ANGEL_ORDER_TYPES_CONFIRMED=true` likho.
2. **Static IP:** VM ka Reserved Public IP https://smartapi.angelone.in pe apni app ke static IP field mein register karo aur `.env` mein `ANGEL_PUBLIC_IP=<IP>` likho.
3. **Research:** VM pe `npm run research` chalao. Ye `research/validation_report.json` banata hai, jise gates padhte hain. Report 45 din se purani ho ya strategy code badla ho to dobara chalao. **Abhi ki strategy (breadth-drift-v1) 2 research gates fail karti hai** (t-stat 1.58, aur entry window 15 min khiskane pe edge khatam). Matlab: abhi LIVE mat jao, PAPER chalne do.
4. **Pehle PAPER chalao:** journal mein kam se kam 30 paper trades, net profit, PF ≥ 1.2 aur max drawdown ≤ 10% chahiye.
5. **Alerts:** `ALERT_WEBHOOK_URL` set karo (Telegram/Slack/Discord), taaki trade, error ya kill switch ki khabar phone pe aaye.
6. **Drill:** LIVE se pehle PAPER position pe ek baar **Kill Switch** dabao: position band honi chahiye, aur release karne tak bot arm nahi hona chahiye.

LIVE ke pehle 10 trades RMS capital ke 25% pe size hote hain, phir 30 trades tak 50%, uske baad poora.
