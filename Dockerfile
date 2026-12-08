FROM node:20-alpine

# تثبيت git وأدوات البناء الضرورية لحزم Baileys على Alpine حتى لا يفشل npm install بكود 254
RUN apk add --no-cache git python3 make g++ ca-certificates

WORKDIR /app

# نسخ ملفات الحزم أولاً للاستفادة من كاش البناء في SnapDeploy
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && rm -rf /root/.npm

# نسخ باقي ملفات البوت وإعطاء صلاحيات لمجلد جلسة واتساب (مهم لـ Hugging Face و Koyeb)
COPY . .
RUN mkdir -p /app/auth_info_baileys && chmod -R 777 /app

# تحديد سقف الذاكرة ليشتغل بسلاسة داخل باقة 512MB RAM أو أعلى
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=384"
ENV PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["npm", "start"]
