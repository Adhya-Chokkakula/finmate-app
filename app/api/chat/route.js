import { NextResponse } from 'next/server';
const { getDb } = require('@/lib/db');
const { getUserFromRequest } = require('@/lib/auth');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export async function POST(request) {
  const payload = getUserFromRequest(request);
  if (!payload) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const { message } = await request.json();
  const db = getDb();

  db.prepare('INSERT INTO chat_messages (user_id, role, content) VALUES (?, ?, ?)').run(payload.id, 'user', message);

  const profile = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(payload.id);
  const user = db.prepare('SELECT name, mode, partner_name FROM users WHERE id = ?').get(payload.id);
  const recentMessages = db.prepare('SELECT role, content FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 8').all(payload.id).reverse();

  // Create a ReadableStream for real-time streaming with OpenAI
  const readable = new ReadableStream({
    async start(controller) {
      const apiKey = process.env.OPENAI_API_KEY;
      
      const nw = (profile.mutual_funds||0) + (profile.stocks||0) + (profile.fd_ppf||0) + (profile.gold||0);
      let totalIncome = profile.income || 0;
      let totalExpenses = profile.expenses || 0;
      let totalEmi = profile.emi || 0;
      let fireNetWorth = nw;
      
      if (user.mode === 'couple') {
        totalIncome += profile.partner_income || 0;
        totalExpenses += profile.partner_expenses || 0;
        totalEmi += profile.partner_emi || 0;
        fireNetWorth += (profile.partner_mutual_funds || 0) + (profile.partner_stocks || 0) + (profile.partner_fd_ppf || 0) + (profile.partner_gold || 0);
      }
      
      const monthlySavings = totalIncome - totalExpenses - totalEmi;
      const retYear = profile.retirement_year || 2045;
      const currentYear = new Date().getFullYear();
      const yearsToRetire = retYear - currentYear;
      const age = profile.age || 28;
      const retireAge = age + yearsToRetire;
      
      // FIRE Corpus (25x annual expenses, adjusted for 6% inflation)
      const annualExpenses = (totalExpenses + totalEmi) * 12;
      const inflationRate = 0.06;
      const futureAnnualExpenses = annualExpenses * Math.pow(1 + inflationRate, yearsToRetire > 0 ? yearsToRetire : 0);
      const fireCorpus = futureAnnualExpenses * 25;
      
      const rateMap = { conservative: 0.09, moderate: 0.12, aggressive: 0.15 };
      const annualRate = rateMap[profile.risk_level] || 0.12;
      const monthlyRate = annualRate / 12;
      
      let sipNeeded = 0;
      const months = yearsToRetire * 12;
      if (months > 0 && monthlyRate > 0) {
        const fvExisting = fireNetWorth * Math.pow(1 + monthlyRate, months);
        const remaining = fireCorpus - fvExisting;
        if (remaining > 0) {
          sipNeeded = remaining * monthlyRate / (Math.pow(1 + monthlyRate, months) - 1);
        }
      }

      const sipStr = sipNeeded > 0 ? `₹${Math.round(sipNeeded)}/mo` : 'No extra SIP needed! 🎉';

      // Add timeout wrapper (15 seconds for OpenAI)
      const timeoutId = setTimeout(() => {
        const msg = '⏱️ API is slow. Here\'s your quick summary: Monthly surplus ₹' + Math.round(monthlySavings) + ', Need SIP: ' + sipStr + ', Retire at ' + retireAge;
        controller.enqueue(new TextEncoder().encode(msg));
        db.prepare('INSERT INTO chat_messages (user_id, role, content) VALUES (?, ?, ?)').run(payload.id, 'assistant', msg);
        controller.close();
      }, 15000);

      if (apiKey) {

        const systemPrompt = `You are FinMate AI, a warm friendly personal finance buddy in an Indian mobile app. Your PRIMARY goal is to help users with their finances in a fun, relatable way.

IMPORTANT RULES:
- ALWAYS give finance-relevant responses. Every message should connect to money/finance topics.
- Use the user's ACTUAL data below when responding to queries about their plans
- When they ask to adjust plans, provide recommendations based on their specific numbers
- Keep replies SHORT (2-3 paragraphs max)
- Use 1-3 emojis naturally
- NEVER give irrelevant non-finance responses

PERSONAL CONTEXT:
${user.name}, age ${age}, ${profile.city} | Mode: ${user.mode === 'couple' ? 'Couple 💕' : 'Individual 👤'}

💰 CORE FINANCES:
- Monthly Income: ₹${totalIncome}
- Monthly Expenses: ₹${totalExpenses}
- Monthly EMI: ₹${totalEmi}
- Monthly Surplus: ₹${monthlySavings}
- Net Worth: ₹${fireNetWorth}
- Risk Level: ${profile.risk_level}

🔥 FIRE PLAN:
- Target Retirement Year: ${retYear}
- Retire at Age: ${retireAge}
- Years to Go: ${yearsToRetire}
- FIRE Corpus Needed: ₹${Math.round(fireCorpus)}
- Current Progress: ₹${fireNetWorth}
- Monthly SIP Recommended: ₹${Math.round(sipNeeded)}
- Expected Return: ${(annualRate * 100).toFixed(1)}% p.a.

📈 PORTFOLIO:
- Mutual Funds: ₹${profile.mutual_funds || 0}
- Stocks/Equity: ₹${profile.stocks || 0}
- FD/PPF/NPS: ₹${profile.fd_ppf || 0}
- Gold/Others: ₹${profile.gold || 0}`;

        const messages = [
          { role: 'system', content: systemPrompt }
        ];
        
        // Add recent chat history
        for (const msg of recentMessages) {
          messages.push({ role: msg.role, content: msg.content });
        }
        
        // Add current user message
        messages.push({ role: 'user', content: message });

        let fullReply = '';
        // Single attempt with OpenAI (no retries needed - it's faster)
        try {
          const res = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model: 'gpt-4o-mini',
              messages: messages,
              stream: true,
              temperature: 0.7,
              max_tokens: 500
            })
          });

          if (!res.ok) {
            const errorData = await res.text();
            console.error(`OpenAI API error: ${res.status}`, errorData);
            throw new Error(`API error: ${res.status}`);
          }

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value);
            const lines = chunk.split('\n');

              for (const line of lines) {
                if (line.startsWith('data: ')) {
                  try {
                    const jsonStr = line.slice(6);
                    if (jsonStr === '[DONE]') continue;
                    
                    const data = JSON.parse(jsonStr);
                    if (data.choices && data.choices[0]?.delta?.content) {
                      const text = data.choices[0].delta.content;
                      fullReply += text;
                      controller.enqueue(new TextEncoder().encode(text));
                    }
                  } catch (e) {
                    // Skip parsing errors
                  }
                }
              }
            }

            // Save to database
            db.prepare('INSERT INTO chat_messages (user_id, role, content) VALUES (?, ?, ?)').run(payload.id, 'assistant', fullReply);
            clearTimeout(timeoutId);
            controller.close();
            return;
        } catch (error) {
          console.error('Chat API error:', error.message);
          // Fallback response
              let fallbackMsg = '';
              const msg_lower = message.toLowerCase();
              const formattedSip = sipNeeded > 0 ? `₹${Math.round(sipNeeded)}/month` : 'Stay consistent with your current investments! (No extra SIP needed)';
              
              if (msg_lower.includes('sip') || msg_lower.includes('invest')) {
                fallbackMsg = `📈 SIP (Systematic Investment Plan) helps you invest regularly without timing the market. Based on your profile, you might need ${formattedSip === 'Stay consistent with your current investments! (No extra SIP needed)' ? formattedSip : 'to invest ' + formattedSip} to reach your FIRE goal of ₹${Math.round(fireCorpus)} by year ${retYear}. Would you like suggestions?`;
              } else if (msg_lower.includes('retire') || msg_lower.includes('fire')) {
                fallbackMsg = `🔥 Your FIRE plan: Retire at age ${retireAge} in year ${retYear}. Current progress: ₹${Math.round(fireNetWorth)}/₹${Math.round(fireCorpus)}. ${sipNeeded > 0 ? 'Stay consistent with ' + formattedSip + ' SIP!' : formattedSip}`;
              } else if (msg_lower.includes('tax') || msg_lower.includes('save')) {
                fallbackMsg = `💰 Tax planning tips: Max out ₹80C (₹1.5L), ₹80D (health), NPS. Your income ₹${Math.round(totalIncome)}/mo can benefit from strategic investing. Want old vs new tax regime analysis?`;
              } else if (msg_lower.includes('expense') || msg_lower.includes('budget')) {
                const savingsRate = totalIncome > 0 ? ((monthlySavings / totalIncome) * 100).toFixed(1) : 0;
                fallbackMsg = `💸 Your monthly financials: Income ₹${Math.round(totalIncome)}, Expenses ₹${Math.round(totalExpenses)}, EMI ₹${Math.round(totalEmi)}, Savings ₹${Math.round(monthlySavings)}. Savings rate: ${savingsRate}%. ${savingsRate < 30 ? 'Try to increase to 30%+' : 'Great savings rate!'} 🎯`;
              } else if (msg_lower.includes('portfolio')) {
                fallbackMsg = `📊 Your current portfolio: Mutual Funds ₹${profile.mutual_funds}, Stocks ₹${profile.stocks}, FD/PPF ₹${profile.fd_ppf}, Gold ₹${profile.gold}. Total: ₹${Math.round(fireNetWorth)}. Risk level: ${profile.risk_level}. Rebalance quarterly?`;
              } else {
                fallbackMsg = `👤 Hi ${user.name}! Here's your profile summary:\n💰 Income: ₹${Math.round(totalIncome)}/mo | Savings: ₹${Math.round(monthlySavings)}/mo\n📈 Net Worth: ₹${Math.round(fireNetWorth)} | SIP: ${sipNeeded > 0 ? '₹' + Math.round(sipNeeded) + '/mo' : 'Target met 🎯'}\n🔥 Retire at ${retireAge} (Year ${retYear}) | ${yearsToRetire} years to go\n\nWhat would you like to know?`;
              }
              
              controller.enqueue(new TextEncoder().encode(fallbackMsg));
              db.prepare('INSERT INTO chat_messages (user_id, role, content) VALUES (?, ?, ?)').run(payload.id, 'assistant', fallbackMsg);
              clearTimeout(timeoutId);
              controller.close();
              return;
        }
      } else {
        const msg = 'API key not configured. Please add OPENAI_API_KEY to environment variables.';
        controller.enqueue(new TextEncoder().encode(msg));
        clearTimeout(timeoutId);
        controller.close();
      }
    }
  });

  return new NextResponse(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    }
  });
}

export async function GET(request) {
  const payload = getUserFromRequest(request);
  if (!payload) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const db = getDb();
  const messages = db.prepare('SELECT role, content, created_at FROM chat_messages WHERE user_id = ? ORDER BY id ASC LIMIT 100').all(payload.id);
  return NextResponse.json({ messages });
}
