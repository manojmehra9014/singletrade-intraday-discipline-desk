# Deploy: Oracle Cloud VM pe 24x7

## Setup kaisa hoga

```
Oracle VM (Ubuntu, 24x7)
  ├─ systemd  →  server.ts (bot loop + API + dashboard) on 127.0.0.1:3000
  └─ Caddy    →  https://<aapka-naam>.duckdns.org  →  127.0.0.1:3000
```

- Bot VM pe hamesha chalta rahega. Crash ya reboot hone par systemd khud restart karega.
- Dashboard dekhne ke liye apna HTTPS URL kholo, phone se bhi chalega. Browser password maangega (`DESK_PASSWORD`).
- Port 3000 bahar kabhi nahi khulta. Bahar se sirf Caddy (80/443) dikhta hai, jo HTTPS deta hai, taaki password plain text mein na jaaye.

## Kharcha

| Kya | Kitna |
|---|---|
| VM (Always Free: Ampere A1 ARM) | $0 |
| Public IP (static, LIVE ke liye zaroori) | $0 |
| Domain (DuckDNS subdomain) | $0 |

Angel One sirf registered **static IP** se aaye orders leta hai. Oracle VM ka public IP fixed rehta hai, isliye PAPER aur LIVE dono yahin chalenge.

---

## Steps

### 1. VM banao

1. https://cloud.oracle.com pe account banao. **Home region** Mumbai ya Hyderabad chuno. Always Free resources sirf home region mein milte hain, aur ye baad mein badla nahi ja sakta.
2. **Compute → Instances → Create instance**:
   - Image: **Ubuntu 24.04**
   - Shape: **VM.Standard.A1.Flex**, 1 OCPU / 6 GB RAM kaafi hai. (`E2.1.Micro` mein sirf 1 GB RAM hai, `npm run build` ke time memory khatam ho sakti hai.)
   - SSH key add karo.
3. Instance ban jaane par uska **Public IP** note karo.
4. IP fixed rakhne ke liye: Instance → **Attached VNICs → IPv4 Addresses** mein ephemeral IP ko **Reserved Public IP** mein badal do. Isse instance dobara banana pade tab bhi IP wahi rahega.

### 2. Firewall kholo (80 aur 443)

Oracle mein do jagah firewall hai, dono kholne padenge.

**a. VCN Security List:** Instance → Subnet → Default Security List → **Add Ingress Rules**: source `0.0.0.0/0`, TCP, destination port `80,443`.

**b. VM ke andar iptables** (Oracle ki Ubuntu image baaki sab block karti hai):

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

Port 3000 mat kholna.

### 3. Domain (DuckDNS)

https://www.duckdns.org pe login karo, ek subdomain banao (jaise `mytrade.duckdns.org`), aur usme VM ka Public IP daal do.

### 4. Node 22 aur code

```bash
ssh ubuntu@<VM-IP>
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git
git clone <aapka-repo-url> ~/singletrade
cd ~/singletrade
npm install
npm run build
```

Repo private hai, isliye clone ke liye GitHub ka **deploy key** ya personal access token chahiye hoga.

### 5. `.env` banao

```bash
cp .env.example .env
nano .env
chmod 600 .env
```

```
ANGEL_API_KEY=...
ANGEL_CLIENT_ID=...
ANGEL_PIN=...
ANGEL_TOTP_SECRET=...
HOST=127.0.0.1
DESK_PASSWORD=<lamba strong password>
AUTO_START=true
```

`HOST=127.0.0.1` hi rakho. Bahar ka traffic Caddy sambhalega. `DESK_PASSWORD` zaroor daalo, kyunki Caddy ke through URL public hai.

### 6. systemd service

```bash
sudo cp deploy/singletrade.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now singletrade
curl http://127.0.0.1:3000/api/health      # {"ok":true,...}
```

Logs: `journalctl -u singletrade -f`

### 7. Caddy (HTTPS)

```bash
sudo apt install -y caddy
echo 'mytrade.duckdns.org {
    reverse_proxy 127.0.0.1:3000
}' | sudo tee /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Caddy khud Let's Encrypt certificate le lega. Ab `https://mytrade.duckdns.org` kholo, password daalo, aur dashboard aa jaayega.

### 8. LIVE ke liye: static IP

VM ka Public IP https://smartapi.angelone.in pe apni app ke **static IP** field mein daalo. Railway jaisa koi extra plan nahi lena padta.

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
cd ~/singletrade
git pull
npm install
npm run build
sudo systemctl restart singletrade
```

**Market hours (09:15–15:30) mein restart mat karo.**

## Backup

`data/` VM ki disk pe rehta hai, deploy se reset nahi hota. Phir bhi hafte mein ek baar backup lo:

```bash
scp -r ubuntu@<VM-IP>:~/singletrade/data ./singletrade-backup
```

Ya dashboard ke Journal tab se CSV download kar lo. Oracle console mein **Boot Volume → Backups** bhi le sakte ho.

---

## FAQ

**Oracle mera free VM band kar dega?**
Always Free account mein agar 7 din tak VM ka CPU, network aur memory use 20% se kam rahe, to Oracle use idle maan ke reclaim kar sakta hai. Ye bot halka hai, isliye aisa ho sakta hai. Bachne ke liye account ko **Pay As You Go** pe upgrade karo. Always Free limits ke andar raho to bill phir bhi $0 aata hai, aur PAYG instances reclaim nahi hote.

**VM ka port 3000 seedha kyun nahi kholte?**
Tab password bina HTTPS ke plain text mein jaayega. Caddy free HTTPS deta hai.

**Vercel/Netlify pe bot kyun nahi chal sakta?**
Wo serverless hain. Function thodi der chalta hai aur band ho jaata hai, disk reset ho jaati hai, aur static IP nahi milta. Bot ko 24x7 loop chahiye.

---

## LIVE se pehle

1. **Order types:** Angel One ke 1 April 2026 wale notice ke hisaab se algo mein MARKET/IOC orders allowed nahi ho sakte. Bot exit ke liye MARKET aur SL ke liye STOPLOSS_MARKET use karta hai. **Pehle Angel One se confirm karo**, warna exits fail ho sakte hain.
2. **Pehle PAPER chalao:** LIVE unlock hone ke liye journal mein 20 paper trades chahiye. Kuch hafte dekho ki roz sab apne aap theek chal raha hai.
