#!/usr/bin/env bash
# One-shot setup on a fresh Ubuntu VM (Oracle Always Free). Safe to re-run.
#   git clone <repo-url> ~/singletrade && bash ~/singletrade/deploy/setup.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

if ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

# The 1 GB VM (E2.1.Micro) runs out of memory during the build without swap.
if [ ! -f /swapfile ] && [ "$(free -m | awk '/Mem:/{print $2}')" -lt 2000 ]; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

npm install
npm run build
[ -f .env ] || { cp .env.example .env; chmod 600 .env; }

sed -e "s|^User=.*|User=$USER|" -e "s|^WorkingDirectory=.*|WorkingDirectory=$DIR|" \
  deploy/singletrade.service | sudo tee /etc/systemd/system/singletrade.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable singletrade
sudo systemctl restart singletrade
sleep 5
curl -fsS http://127.0.0.1:3000/api/health && echo || echo "Not up yet. Check: journalctl -u singletrade -f"

cat <<EOF

Desk is running. Next:
  1. nano $DIR/.env        (fill the ANGEL_* values)
  2. sudo systemctl restart singletrade
  3. On your laptop: ssh -N -L 3000:127.0.0.1:3000 $USER@<VM-IP>
     then open http://localhost:3000
EOF
