require('dotenv').config();
const express = require('express');
const MetaApi = require('metaapi.cloud-sdk').default;

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY;
const METAAPI_TOKEN = process.env.METAAPI_TOKEN;
const METAAPI_ACCOUNT_ID = process.env.METAAPI_ACCOUNT_ID;

const metaApi = METAAPI_TOKEN ? new MetaApi(METAAPI_TOKEN) : null;

// وضعیت داخلی سرور (در حافظه — برای شروع کافیه)
let botIsActive = false;
let riskSettings = {
  riskPerTradePct: parseFloat(process.env.RISK_PER_TRADE_PCT || '1'),
  maxDailyLossPct: parseFloat(process.env.MAX_DAILY_LOSS_PCT || '3'),
  minRiskRewardRatio: parseFloat(process.env.MIN_RISK_REWARD || '1.5'),
  maxOpenPositions: parseInt(process.env.MAX_OPEN_POSITIONS || '3'),
  avoidHighImpactNews: true
};
let tradeLog = []; // معاملاتی که از طریق این سرور اجرا شدن

// ---------- احراز هویت ساده ----------
function requireAuth(req, res, next) {
  const auth = req.headers['authorization'] || '';
  const token = auth.replace('Bearer ', '');
  if (!API_KEY || token !== API_KEY) {
    return res.status(401).json({ error: 'کلید API نامعتبر است' });
  }
  next();
}

// ---------- کمکی: گرفتن اتصال به حساب MetaApi ----------
async function getAccountConnection() {
  if (!metaApi || !METAAPI_ACCOUNT_ID) {
    throw new Error('METAAPI_TOKEN یا METAAPI_ACCOUNT_ID تنظیم نشده');
  }
  const account = await metaApi.metatraderAccountApi.getAccount(METAAPI_ACCOUNT_ID);
  if (account.state !== 'DEPLOYED') {
    await account.deploy();
  }
  await account.waitConnected();
  const connection = account.getRPCConnection();
  await connection.connect();
  await connection.waitSynchronized();
  return connection;
}

// ---------- وضعیت ربات ----------
app.get('/api/bot/status', requireAuth, async (req, res) => {
  try {
    const connection = await getAccountConnection();
    const info = connection.terminalState.accountInformation;
    const positions = connection.terminalState.positions;
    res.json({
      connectionStatus: 'CONNECTED',
      isTradingActive: botIsActive,
      accountBalance: info.balance,
      accountEquity: info.equity,
      openPositionsCount: positions.length,
      dailyPnL: tradeLog
        .filter(t => isToday(t.closeTime))
        .reduce((sum, t) => sum + (t.profit || 0), 0)
    });
  } catch (e) {
    res.status(500).json({
      connectionStatus: 'ERROR',
      isTradingActive: botIsActive,
      error: e.message
    });
  }
});

app.post('/api/bot/start', requireAuth, (req, res) => {
  botIsActive = true;
  res.json({ ok: true });
});

app.post('/api/bot/stop', requireAuth, (req, res) => {
  botIsActive = false;
  res.json({ ok: true });
});

// ---------- معاملات ----------
app.get('/api/trades', requireAuth, async (req, res) => {
  try {
    const connection = await getAccountConnection();
    const openPositions = connection.terminalState.positions.map(p => ({
      id: String(p.id),
      symbol: p.symbol,
      direction: p.type === 'POSITION_TYPE_BUY' ? 'BUY' : 'SELL',
      entryPrice: p.openPrice,
      stopLoss: p.stopLoss || 0,
      takeProfit: p.takeProfit || 0,
      exitPrice: null,
      lotSize: p.volume,
      openTime: new Date(p.time).getTime(),
      closeTime: null,
      profit: p.profit,
      strategyTag: 'PriceAction+RSI',
      status: 'OPEN'
    }));
    res.json([...openPositions, ...tradeLog]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- تنظیمات ریسک ----------
app.get('/api/settings/risk', requireAuth, (req, res) => res.json(riskSettings));

app.put('/api/settings/risk', requireAuth, (req, res) => {
  riskSettings = { ...riskSettings, ...req.body };
  res.json({ ok: true });
});

// ---------- Webhook از TradingView ----------
// Pine Script Alert باید یک JSON مثل این بفرسته:
// { "secret": "همون API_KEY", "symbol": "EURUSD", "action": "buy", "price": 1.0842,
//   "stopLoss": 1.0822, "takeProfit": 1.0872 }
app.post('/webhook/tradingview', async (req, res) => {
  const { secret, symbol, action, price, stopLoss, takeProfit } = req.body;

  if (secret !== API_KEY) {
    return res.status(401).json({ error: 'کلید نامعتبر' });
  }
  if (!botIsActive) {
    return res.json({ skipped: true, reason: 'ربات در حال حاضر غیرفعاله' });
  }

  try {
    // بررسی نسبت ریسک به ریوارد قبل از اجرا
    const risk = Math.abs(price - stopLoss);
    const reward = Math.abs(takeProfit - price);
    const rr = risk > 0 ? reward / risk : 0;
    if (rr < riskSettings.minRiskRewardRatio) {
      return res.json({ skipped: true, reason: `RR (${rr.toFixed(2)}) کمتر از حداقل مجازه` });
    }

    const connection = await getAccountConnection();

    // بررسی حداکثر پوزیشن همزمان
    if (connection.terminalState.positions.length >= riskSettings.maxOpenPositions) {
      return res.json({ skipped: true, reason: 'به حداکثر پوزیشن همزمان رسیدیم' });
    }

    // محاسبه حجم معامله بر اساس درصد ریسک (ساده‌شده — برای دقت کامل باید pip value واقعی نماد لحاظ بشه)
    const accountInfo = connection.terminalState.accountInformation;
    const riskAmount = accountInfo.balance * (riskSettings.riskPerTradePct / 100);
    const lotSize = Math.max(0.01, Math.round((riskAmount / (risk * 100000)) * 100) / 100);

    let result;
    if (action === 'buy') {
      result = await connection.createMarketBuyOrder(symbol, lotSize, stopLoss, takeProfit);
    } else if (action === 'sell') {
      result = await connection.createMarketSellOrder(symbol, lotSize, stopLoss, takeProfit);
    } else {
      return res.status(400).json({ error: 'action باید buy یا sell باشه' });
    }

    res.json({ executed: true, lotSize, orderId: result.orderId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function isToday(timestamp) {
  if (!timestamp) return false;
  const d = new Date(timestamp);
  const now = new Date();
  return d.toDateString() === now.toDateString();
}

app.get('/', (req, res) => res.send('Trading bot server در حال اجراست ✅'));

app.listen(PORT, () => console.log(`سرور روی پورت ${PORT} اجرا شد`));
