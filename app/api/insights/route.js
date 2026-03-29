import { NextResponse } from 'next/server';
const { getDb } = require('@/lib/db');
const { getUserFromRequest } = require('@/lib/auth');

export async function GET(request) {
  const payload = getUserFromRequest(request);
  if (!payload) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const db = getDb();
  const profile = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(payload.id);
  const user = db.prepare('SELECT name, mode, partner_name FROM users WHERE id = ?').get(payload.id);

  if (!profile) {
    return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
  }

  // Calculate key metrics
  let totalIncome = profile.income || 0;
  let totalExpenses = profile.expenses || 0;
  let totalEmi = profile.emi || 0;
  let totalSavings = profile.savings || 0;
  let netWorth = (profile.mutual_funds || 0) + (profile.stocks || 0) + (profile.fd_ppf || 0) + (profile.gold || 0);

  if (!profile.income) {
    // Quick fallback for incomplete profiles
    return NextResponse.json({
      insights: '👋 Welcome! Complete your profile in the onboarding to get personalized AI insights.',
      metrics: {
        savingsRate: 0,
        expenseRatio: 0,
        netWorth: 0,
        monthlySurplus: 0,
        sipNeeded: 0,
        fireCorpus: 0,
        yearsToRetire: 0,
        retireAge: 0
      }
    });
  }

  if (user.mode === 'couple') {
    totalIncome += profile.partner_income || 0;
    totalExpenses += profile.partner_expenses || 0;
    totalEmi += profile.partner_emi || 0;
    totalSavings += profile.partner_savings || 0;
    netWorth += (profile.partner_mutual_funds || 0) + (profile.partner_stocks || 0) + (profile.partner_fd_ppf || 0) + (profile.partner_gold || 0);
  }

  const monthlySurplus = totalIncome - totalExpenses - totalEmi;
  const savingsRate = totalIncome > 0 ? ((monthlySurplus / totalIncome) * 100).toFixed(1) : 0;
  const expenseRatio = totalIncome > 0 ? (((totalExpenses + totalEmi) / totalIncome) * 100).toFixed(1) : 0;

  // FIRE calculations
  const retYear = profile.retirement_year || 2045;
  const currentYear = new Date().getFullYear();
  const yearsToRetire = retYear - currentYear;
  const age = profile.age || 28;
  const retireAge = age + yearsToRetire;

  const rateMap = { conservative: 0.09, moderate: 0.12, aggressive: 0.15 };
  const annualRate = rateMap[profile.risk_level] || 0.12;
  const monthlyRate = annualRate / 12;

  // FIRE corpus (25x annual expenses, adjusted for 6% inflation)
  const annualExpenses = (totalExpenses + totalEmi) * 12;
  const inflationRate = 0.06;
  const futureAnnualExpenses = annualExpenses * Math.pow(1 + inflationRate, yearsToRetire > 0 ? yearsToRetire : 0);
  const fireCorpus = futureAnnualExpenses * 25;

  let sipNeeded = 0;
  const months = yearsToRetire * 12;
  if (months > 0 && monthlyRate > 0) {
    // Use consistent monthly compounding for both existing and new investments
    const fvExisting = netWorth * Math.pow(1 + monthlyRate, months);
    const remaining = fireCorpus - fvExisting;
    if (remaining > 0) {
      sipNeeded = remaining * monthlyRate / (Math.pow(1 + monthlyRate, months) - 1);
    }
  }

  // Generate insights based on user data
  const insights = [];
  const recommendations = [];

  // Insight 1: Savings rate
  if (savingsRate < 20) {
    insights.push(`⚠️ Your savings rate is ${savingsRate}%. Aim for at least 30% of income for faster FIRE.`);
    recommendations.push(`💡 Reduce discretionary spend by 5-10% to boost savings rate.`);
  } else if (savingsRate >= 30) {
    insights.push(`🔥 Excellent! Your savings rate is ${savingsRate}%. You're on track for FIRE!`);
  } else {
    insights.push(`✅ Your savings rate is ${savingsRate}%. Keep it up!`);
  }

  // Insight 2: Net worth
  if (netWorth === 0) {
    insights.push(`👀 You haven't recorded any investments yet. Starting early = compounding magic!`);
    recommendations.push(`📈 Start with a beginner SIP in diversified mutual funds (₹5,000-10,000/month).`);
  } else if (netWorth < totalIncome * 6) {
    insights.push(`📊 Your net worth is ₹${Math.round(netWorth)}. Build an emergency fund (6-12 months expenses).`);
    recommendations.push(`🏦 Prioritize liquid savings before aggressive equity investing.`);
  } else {
    insights.push(`💰 Strong net worth of ₹${Math.round(netWorth)}! You're building wealth systematically.`);
  }

  // Insight 3: FIRE timeline
  if (yearsToRetire <= 0) {
    insights.push(`🎉 You're already at your FIRE target year! Time to optimize retirement corpus.`);
    recommendations.push(`🎯 Review your portfolio allocation and ensure 25x corpus for safe withdrawal.`);
  } else if (yearsToRetire > 30) {
    insights.push(`⏰ You have ${yearsToRetire} years to FIRE. The power of compounding will work miracles!`);
    recommendations.push(`🚀 Increase equity allocation to 80-90% for long-term growth.`);
  } else if (sipNeeded > 0) {
    insights.push(`💸 Monthly SIP needed: ₹${Math.round(sipNeeded)} to retire at ${retireAge}.`);
    recommendations.push(`📅 Set up automatic SIP investments to stay disciplined.`);
  }

  // Add risk insight
  const riskLabel = { conservative: 'Conservative 😰', moderate: 'Moderate 😐', aggressive: 'Aggressive 🚀' };
  recommendations.push(`🎯 Your profile (${riskLabel[profile.risk_level] || 'Moderate'}) suggests ${profile.risk_level === 'aggressive' ? '80% equity, 15% debt, 5% gold' : profile.risk_level === 'conservative' ? '40% equity, 45% debt, 15% gold' : '65% equity, 25% debt, 10% gold'} allocation.`);

  const insightText = [
    '🧠 **AI Financial Insights**',
    '',
    '📌 **Key Findings:**',
    ...insights,
    '',
    '💡 **Recommendations:**',
    ...recommendations,
    '',
    `📊 **Your Summary:** Savings Rate: ${savingsRate}% | Expense Ratio: ${expenseRatio}% | Net Worth: ₹${Math.round(netWorth)}`
  ].join('\n');

  // Update insights in DB
  db.prepare(`
    INSERT INTO ai_insights (user_id, insights_text, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET insights_text = excluded.insights_text, updated_at = excluded.updated_at
  `).run(payload.id, insightText);

  return NextResponse.json({
    insights: insightText,
    metrics: {
      savingsRate: parseFloat(savingsRate),
      expenseRatio: parseFloat(expenseRatio),
      netWorth: Math.round(netWorth),
      monthlySurplus: Math.round(monthlySurplus),
      sipNeeded: Math.round(sipNeeded),
      fireCorpus: Math.round(fireCorpus),
      yearsToRetire,
      retireAge
    }
  });
}
