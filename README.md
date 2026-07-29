# Trading Bot Server

سرور میانی: از TradingView سیگنال می‌گیره، ریسک رو چک می‌کنه، از طریق MetaApi روی MT4/MT5 معامله اجرا می‌کنه.

## Endpoints
- `GET /api/bot/status` — وضعیت حساب و ربات
- `POST /api/bot/start` / `POST /api/bot/stop`
- `GET /api/trades`
- `GET /api/settings/risk` / `PUT /api/settings/risk`
- `POST /webhook/tradingview` — جایی که TradingView Alert بهش وصل می‌شه

همه به جز webhook نیاز به هدر `Authorization: Bearer <API_KEY>` دارن.
