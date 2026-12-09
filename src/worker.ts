/**
 * NeuroSynk Cloudflare Worker Backend
 * Multi-tier Free AI Cascade:
 * 1. Google Gemini 2.5 Flash / 2.5 Flash Lite / 2.0 Flash (when valid user/env key provided)
 * 2. Cloudflare Workers AI Native Binding (env.AI - Free, zero API key required)
 * 3. Pollinations OpenAI-compatible Free Endpoint (Keyless fallback)
 * 4. Local Edge-Biomechanical heuristics (Privacy Safe)
 */

export interface Env {
  GEMINI_API_KEY?: string;
  AI?: {
    run: (model: string, input: any) => Promise<any>;
  };
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-api-key, x-gemini-api-key",
  "Access-Control-Expose-Headers": "X-NeuroSynk-AI-Provider",
};

const LEAKED_GEMINI_KEY = "AIzaSyBljBmluUvfywcoql0IoZ72xdfss_hh3p8";

function cleanConversationalGoal(raw: string): string {
  let cleaned = String(raw || "").trim();
  for (let i = 0; i < 3; i++) {
    cleaned = cleaned
      .replace(/^(hola(\s+chat|\s+bot|\s+focusbud)?[,.\s]*)/i, "")
      .replace(/^(buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hey|hi|hello)[,.\s]*/i, "")
      .replace(/^(hoy|ahora(\s+mismo)?|ahorita|este\s+d[ií]a|pues|bueno|mira|oye)[,.\s]+/i, "")
      .replace(/^(quiero|necesito|quisiera|me\s+gustar[ií]a|voy\s+a|tengo\s+que|debo|hay\s+que)\s+/i, "")
      .trim();
  }
  if (!cleaned) return String(raw || "").trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function getEffectiveGeminiKey(env: Env, request?: Request, bodyKey?: string): string {
  const reqKey = (
    request?.headers.get("x-gemini-api-key") ||
    request?.headers.get("x-api-key") ||
    bodyKey ||
    ""
  ).trim().replace(/^["']|["']$/g, "");
  const envKey = (env.GEMINI_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  const candidate = (reqKey.startsWith("AIza") ? reqKey : "") || (envKey.startsWith("AIza") ? envKey : "");
  if (!candidate || candidate === LEAKED_GEMINI_KEY) {
    return "";
  }
  return candidate;
}

function jsonWithProvider(data: any, provider: string, status: number = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      ...CORS_HEADERS,
      "X-NeuroSynk-AI-Provider": provider,
    },
  });
}

function extractJsonFromText(raw: string): any {
  const stripped = raw.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
  }
  return JSON.parse(stripped);
}

function normalizeStepItem(item: any): string {
  if (typeof item === "string") return item.replace(/\*/g, "").trim();
  if (item && typeof item === "object") {
    const candidate = item.step || item.text || item.description || item.action || item.title || item.content || "";
    return String(candidate).replace(/\*/g, "").trim();
  }
  return String(item || "").trim();
}

interface AICallResult {
  text: string;
  provider: string;
}

async function callAIModelWithMeta(
  prompt: string,
  systemPrompt: string,
  env: Env,
  request?: Request,
  temperature: number = 0.7,
  maxTokens: number = 2048,
  bodyKey?: string
): Promise<AICallResult> {
  const activeKey = getEffectiveGeminiKey(env, request, bodyKey);

  // Tier 1: Google Gemini (only if a valid non-leaked APIza key is provided)
  if (activeKey) {
    const modelsToTry = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];
    for (const model of modelsToTry) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(activeKey)}`;
        const payload: any = {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens: maxTokens
          }
        };
        if (systemPrompt) {
          payload.systemInstruction = { parts: [{ text: systemPrompt }] };
        }
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12000)
        });
        if (res.ok) {
          const data: any = await res.json();
          const content = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
          const clean = content.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
          if (clean.length > 0) {
            return { text: clean, provider: `google-gemini:${model}` };
          }
        } else {
          console.warn(`[Worker AI] Google Gemini (${model}) status:`, res.status);
          if (res.status === 403 || res.status === 401 || res.status === 400) break;
        }
      } catch (e) {
        console.warn(`[Worker AI] Google Gemini (${model}) error:`, e);
      }
    }
  }

  // Tier 2: Cloudflare Workers AI Native Binding (Free tier, zero API key required)
  if (env.AI) {
    const cfModels = [
      "@cf/meta/llama-3.1-8b-instruct-fast",
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/google/gemma-3-12b-it"
    ];
    const messages: { role: string; content: string }[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: prompt });

    for (const cfModel of cfModels) {
      try {
        const aiRes = await env.AI.run(cfModel, {
          messages,
          temperature,
          max_tokens: Math.min(maxTokens, 2048)
        });
        const rawOut =
          aiRes?.response ??
          aiRes?.result?.response ??
          aiRes?.choices?.[0]?.message?.content ??
          "";
        const rawStr = typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut);
        const clean = rawStr.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
        if (clean.length > 0 && clean !== "{}") {
          return { text: clean, provider: `cloudflare-workers-ai:${cfModel}` };
        }
      } catch (e) {
        console.warn(`[Worker AI] Cloudflare Workers AI (${cfModel}) error:`, e);
      }
    }
  }

  // Tier 3: Free Keyless OpenAI-Compatible Pollinations Endpoints
  const freeEndpoints = [
    { name: "pollinations-gen", url: "https://gen.pollinations.ai/v1/chat/completions" },
    { name: "pollinations-text", url: "https://text.pollinations.ai/openai" }
  ];
  const pollMessages: { role: string; content: string }[] = [];
  if (systemPrompt) pollMessages.push({ role: "system", content: systemPrompt });
  pollMessages.push({ role: "user", content: prompt });

  for (const ep of freeEndpoints) {
    try {
      const res = await fetch(ep.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "openai",
          messages: pollMessages,
          temperature,
          max_tokens: Math.min(maxTokens, 2048)
        }),
        signal: AbortSignal.timeout(15000)
      });
      if (res.ok) {
        const data: any = await res.json();
        const content = data?.choices?.[0]?.message?.content || "";
        const clean = String(content).replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
        if (clean.length > 0) {
          return { text: clean, provider: ep.name };
        }
      } else {
        console.warn(`[Worker AI] ${ep.name} status:`, res.status);
      }
    } catch (e) {
      console.warn(`[Worker AI] ${ep.name} error:`, e);
    }
  }

  throw new Error("All free AI providers failed to respond");
}

async function callAIModel(
  prompt: string,
  systemPrompt: string,
  env: Env,
  request?: Request,
  temperature: number = 0.7,
  maxTokens: number = 2048,
  bodyKey?: string
): Promise<string> {
  const res = await callAIModelWithMeta(prompt, systemPrompt, env, request, temperature, maxTokens, bodyKey);
  return res.text;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // =========================================================================
    // API: STATUS
    // =========================================================================
    if (url.pathname === "/api/api-status") {
      const geminiKey = getEffectiveGeminiKey(env, request);
      const hasWorkersAI = Boolean(env.AI);

      return Response.json({
        hasServerKey: true,
        hasGeminiKey: true,
        keyValid: true,
        hasWorkersAI,
        hasCustomGeminiKey: Boolean(geminiKey),
        hasBasetenKey: false,
        hasMetaKey: false,
        activeProvider: geminiKey ? "gemini" : (hasWorkersAI ? "cloudflare-workers-ai" : "pollinations-free")
      }, { headers: CORS_HEADERS });
    }

    // =========================================================================
    // API: CONTEXT PROBE (Surgical Pre-Focus Contextualization - Max 18 words)
    // =========================================================================
    if (url.pathname === "/api/context-probe" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const message = String(body.message || "").trim();
        const lang = body.language === "en" ? "en" : "es";
        const currentContext = body.currentContext || {};
        const whatGoal = currentContext.whatGoal || null;
        const howMethod = currentContext.howMethod || null;
        const mainBlocker = currentContext.mainBlocker || null;

        // Deterministic extraction helper for fallback & enrichment
        const cleanedMessage = message.replace(/^\[VOICE_BRAIN_DUMP\]\s*/i, "").trim();
        const lowerMsg = cleanedMessage.toLowerCase();
        const isGreetingOnly = /^(hola|buenas|hey|hi|hello|que tal|qué tal|buenos dias|buenos días|buenas tardes|ok|vale)$/i.test(lowerMsg);
        const isNoneBlocker = /^(ninguno|ninguna|nada|no|todo bien|none|nothing|sin bloqueo)$/i.test(lowerMsg);
        const isDontKnow = /^(no\s*s[eé]|nose|idk|no\s+lo\s+s[eé]|cualquiera|recomi[eé]ndame|ay[uú]dame|ayuda|no\s+tengo\s+idea)$/i.test(lowerMsg);

        let nextWhat = whatGoal;
        let nextHow = howMethod;
        let nextBlocker = mainBlocker;

        if (!nextWhat && cleanedMessage && !isGreetingOnly && !isDontKnow) {
          nextWhat = cleanConversationalGoal(cleanedMessage).slice(0, 140);
        } else if (nextWhat && !nextHow && cleanedMessage && !isGreetingOnly) {
          nextHow = isDontKnow
            ? (lang === "es" ? "Práctica guiada con ejercicios paso a paso" : "Guided step-by-step practice exercises")
            : cleanedMessage.slice(0, 140);
        } else if (nextWhat && nextHow && !nextBlocker && cleanedMessage) {
          nextBlocker = (isNoneBlocker || isDontKnow)
            ? (lang === "es" ? "Estructurar el orden paso a paso sin distracciones" : "Structuring step-by-step order without distractions")
            : cleanedMessage.slice(0, 140);
        }

        const filledCount = [nextWhat, nextHow, nextBlocker].filter(Boolean).length;
        const fallbackScore = filledCount === 3 ? 100 : filledCount === 2 ? 68 : filledCount === 1 ? 34 : 0;
        const fallbackTarget: "whatGoal" | "howMethod" | "mainBlocker" | "ready" =
          !nextWhat ? "whatGoal" : !nextHow ? "howMethod" : !nextBlocker ? "mainBlocker" : "ready";

        let fallbackReplyEs = "";
        let fallbackReplyEn = "";

        if (isGreetingOnly && !nextWhat) {
          fallbackReplyEs = "¡Hola! Dime exactamente: ¿qué tarea, examen o proyecto quieres resolver hoy?";
          fallbackReplyEn = "Hello! Tell me: what exact task, exam, or project do you want to tackle today?";
        } else if (isGreetingOnly && nextWhat && !nextHow) {
          fallbackReplyEs = `¡Hola! Para "${nextWhat}", ¿usarás apuntes, libro, código o ejercicios prácticos?`;
          fallbackReplyEn = `Hi! For "${nextWhat}", will you use notes, textbook, code, or practice problems?`;
        } else if (fallbackTarget === "whatGoal") {
          fallbackReplyEs = "¿Qué entregable o resultado concreto quieres lograr hoy?";
          fallbackReplyEn = "What specific deliverable or outcome do you want to achieve today?";
        } else if (fallbackTarget === "howMethod") {
          fallbackReplyEs = `Meta: "${nextWhat}". ¿Cómo lo abordarás (ejercicios, lectura, código, apuntes)?`;
          fallbackReplyEn = `Goal: "${nextWhat}". How will you tackle it (exercises, reading, code, notes)?`;
        } else if (fallbackTarget === "mainBlocker") {
          fallbackReplyEs = isDontKnow
            ? `Te sugiero: "${nextHow}". ¿Qué parte de "${nextWhat}" se te dificulta más ahora?`
            : `Usando "${nextHow}". ¿Qué parte te cuesta más o qué te frena ahora mismo?`;
          fallbackReplyEn = isDontKnow
            ? `I suggest: "${nextHow}". Which part of "${nextWhat}" is hardest for you right now?`
            : `Using "${nextHow}". Which part is hardest or blocking you right now?`;
        } else {
          fallbackReplyEs = `¡Listo! Meta: "${nextWhat}". Elige abajo: 50 Ideas Brian Tracy, Diagrama o Micro-pasos.`;
          fallbackReplyEn = `Ready! Goal: "${nextWhat}". Choose below: 50 Brian Tracy Ideas, Diagram, or Micro-steps.`;
        }

        const fallbackChipsEs =
          fallbackTarget === "whatGoal"
            ? ["Estudiar para examen clave", "Terminar proyecto pendiente", "Resolver guía de ejercicios"]
            : fallbackTarget === "howMethod"
              ? ["Resolviendo ejercicios prácticos", "Resumen y lectura activa", "Práctica en código / laboratorio"]
              : fallbackTarget === "mainBlocker"
                ? ["Me cuesta concentrarme al iniciar", "Fórmulas / conceptos complejos", "Ninguno, quiero ir rápido"]
                : ["🧠 Generar 50 Ideas Brian Tracy", "🕸️ Crear Mapa Mental / Diagrama", "🚀 Dividir en Micro-pasos"];

        const fallbackChipsEn =
          fallbackTarget === "whatGoal"
            ? ["Study for key exam", "Finish pending project", "Solve problem set"]
            : fallbackTarget === "howMethod"
              ? ["Solving practice problems", "Active reading & summary", "Coding / lab practice"]
              : fallbackTarget === "mainBlocker"
                ? ["Hard to focus when starting", "Complex formulas / concepts", "None, want to move fast"]
                : ["🧠 Generate 50 Brian Tracy Ideas", "🕸️ Create Mindmap Flow", "🚀 Split into Micro-steps"];

        try {
          const langName = lang === "es" ? "Spanish (Español)" : "English";
          const sys = `Be brief and fast. Do NOT overthink. You are NeuroSynk's Surgical Productivity Architect.
Your ONLY job before task splitting is to extract 3 strategic pillars from the user:
1. whatGoal (WHAT exact deliverable they want to achieve — strip conversational greetings like "hola chat hoy tengo que" so only the clean goal remains)
2. howMethod (HOW / with what tools or approach they will do it)
3. mainBlocker (WHAT is their #1 current friction, doubt, or obstacle)

STRICT RULES:
- In Spanish, "nose" or "no se" means "no sé" (I don't know). If the user says "nose" / "no sé" / "ayuda" for howMethod, automatically recommend and set howMethod to a concrete study method tailored to whatGoal, and in "reply" suggest that method and ask for mainBlocker.
- If the user says "nose" / "ninguno" / "nada" for mainBlocker, set mainBlocker to a concrete focus point and mark isComplete: true.
- "reply" MUST be ULTRA-SHORT: MAXIMUM 18 WORDS in ${langName}. Direct, natural, zero fluff.
- Provide 3 short "suggestedKeyboardChips" (3-6 words each in ${langName}) tailored to the goal.
- Respond ONLY with valid JSON matching:
{
  "reply": "string (max 18 words in ${langName})",
  "extracted": {
    "whatGoal": string | null,
    "howMethod": string | null,
    "mainBlocker": string | null,
    "isComplete": boolean
  },
  "suggestedKeyboardChips": ["chip1", "chip2", "chip3"]
}`;

          const prompt = `Language: ${langName}
Current Extracted Context: ${JSON.stringify({ whatGoal, howMethod, mainBlocker })}
New User Input: "${message}"`;

          const { text, provider } = await callAIModelWithMeta(prompt, sys, env, request, 0.35, 2048, body.apiKey);
          const data = extractJsonFromText(text);

          if (data && typeof data === "object") {
            const ext = data.extracted || {};
            const finalWhat = (ext.whatGoal ? cleanConversationalGoal(ext.whatGoal) : nextWhat) || null;
            const finalHow = ext.howMethod || nextHow || null;
            const finalBlocker = ext.mainBlocker || nextBlocker || null;
            const count = [finalWhat, finalHow, finalBlocker].filter(Boolean).length;
            const isComplete = Boolean(ext.isComplete || count === 3);
            const completenessScore = count === 3 ? 100 : count === 2 ? 68 : count === 1 ? 34 : 0;
            const nextTargetField: "whatGoal" | "howMethod" | "mainBlocker" | "ready" =
              !finalWhat ? "whatGoal" : !finalHow ? "howMethod" : !finalBlocker ? "mainBlocker" : "ready";

            const rawReply = String(data.reply || "").replace(/[*_#"]/g, "").trim();
            const words = rawReply.split(/\s+/).filter(Boolean);
            const trimmedReply = words.length > 20 ? words.slice(0, 18).join(" ") + "." : rawReply;

            const chips = Array.isArray(data.suggestedKeyboardChips) && data.suggestedKeyboardChips.length > 0
              ? data.suggestedKeyboardChips.map((c: any) => String(c).trim()).filter(Boolean).slice(0, 4)
              : (lang === "es" ? fallbackChipsEs : fallbackChipsEn);

            return jsonWithProvider({
              reply: trimmedReply || (lang === "es" ? fallbackReplyEs : fallbackReplyEn),
              extracted: {
                whatGoal: finalWhat,
                howMethod: finalHow,
                mainBlocker: finalBlocker,
                isComplete,
                completenessScore,
                nextTargetField
              },
              suggestedKeyboardChips: chips
            }, provider);
          }
        } catch (e) {
          console.warn("[Worker /api/context-probe fallback]:", e);
        }

        return jsonWithProvider({
          reply: lang === "es" ? fallbackReplyEs : fallbackReplyEn,
          extracted: {
            whatGoal: nextWhat,
            howMethod: nextHow,
            mainBlocker: nextBlocker,
            isComplete: filledCount === 3,
            completenessScore: fallbackScore,
            nextTargetField: fallbackTarget
          },
          suggestedKeyboardChips: lang === "es" ? fallbackChipsEs : fallbackChipsEn
        }, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: TASK SURVEY (Diagnostic Calibration)
    // =========================================================================
    if (url.pathname === "/api/task-survey" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const task = body.task || "General study";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";

        const fallbackSurvey = lang === "es"
          ? {
            questions: [
              { id: "q1", question: "¿Cuánto tiempo dedicarás a esta sesión?", options: ["25 a 30 minutos (Sprint corto)", "45 a 60 minutos (Sesión estándar)", "90 a 120 minutos (Sesión profunda)"] },
              { id: "q2", question: "¿Qué entregable tangible quieres lograr al terminar este bloque?", options: ["Comprender el concepto central", "Resolver un ejercicio o sección", "Completar un entregable formal"] },
              { id: "q3", question: "¿Cuál es tu nivel de preparación con los materiales?", options: ["Empiezo completamente desde cero", "Tengo apuntes y bases listas", "Domino el tema, listo para producir"] },
              { id: "q4", question: "¿Cómo describirías tu energía y enfoque ahora mismo?", options: ["Energía alta y enfoque claro", "Energía moderada / neutral", "Mente dispersa o fatiga inicial"] },
              { id: "q5", question: "¿En qué momento sueles sentir mayor bloqueo o fricción?", options: ["Al romper la inercia inicial", "A mitad del material técnico denso", "Al cerrar y pulir los detalles finales"] }
            ]
          }
          : {
            questions: [
              { id: "q1", question: "How much time will you dedicate to this session?", options: ["25 to 30 minutes (Short sprint)", "45 to 60 minutes (Standard session)", "90 to 120 minutes (Deep session)"] },
              { id: "q2", question: "What tangible outcome do you want to achieve by the end of this block?", options: ["Understand the core concept", "Solve an exercise or section", "Complete a formal deliverable"] },
              { id: "q3", question: "What is your familiarity or preparation level with the materials?", options: ["Starting completely from scratch", "I have basics and notes ready", "I master the topic, ready to produce"] },
              { id: "q4", question: "How would you describe your energy and focus right now?", options: ["High energy and clear focus", "Moderate / neutral energy", "Scattered mind or initial fatigue"] },
              { id: "q5", question: "At what point do you usually experience the most friction or block?", options: ["Breaking initial starting inertia", "Midway through dense technical material", "Wrapping up and polishing final details"] }
            ]
          };

        try {
          const sys = `You are NeuroSynk's Cognitive Focus Architect.
Design a quick calibration survey of 5 brief, specific questions strictly in ${langName} about the user's goal: "${task}".
Each question MUST have an "options" array of 3 concrete, realistic answer strings in ${langName} (NEVER use generic placeholders like "Opción A" or "Option A").
Respond ONLY with valid JSON matching this exact shape:
{
  "questions": [
    { "id": "q1", "question": "...", "options": ["25-30 min (Sprint)", "45-60 min (Standard)", "90 min (Deep)"] }
  ]
}`;
          const { text, provider } = await callAIModelWithMeta(`Language: ${langName} | Goal: "${task}"`, sys, env, request, 0.7, 2048, body.apiKey);
          const data = extractJsonFromText(text);
          const rawQuestions = data?.questions || data?.preguntas || (Array.isArray(data) ? data : null);
          if (Array.isArray(rawQuestions) && rawQuestions.length >= 3) {
            const sanitized = rawQuestions.map((q: any, i: number) => {
              const rawOpts = q.options || q.opciones || q.choices || q.answers;
              let optsList: string[] = [];
              if (Array.isArray(rawOpts)) {
                optsList = rawOpts.map((o: any) => typeof o === "string" ? o : (o?.text || o?.label || o?.value || String(o))).map((s: string) => s.trim()).filter(Boolean);
              } else if (rawOpts && typeof rawOpts === "object") {
                optsList = Object.values(rawOpts).map((o: any) => String(o).trim()).filter(Boolean);
              }
              const isGenericPlaceholder = optsList.length < 2 || optsList.every((o) => /^opci[oó]n\s*[a-c1-3]$|^option\s*[a-c1-3]$/i.test(o));
              return {
                id: q.id || `q${i + 1}`,
                question: String(q.question || q.pregunta || fallbackSurvey.questions[i % fallbackSurvey.questions.length].question),
                options: isGenericPlaceholder
                  ? fallbackSurvey.questions[i % fallbackSurvey.questions.length].options
                  : optsList.slice(0, 4)
              };
            });
            return jsonWithProvider({ questions: sanitized }, provider);
          }
        } catch (e) {
          console.warn("[Worker /api/task-survey fallback]:", e);
        }

        return jsonWithProvider(fallbackSurvey, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: SPLIT TASK (Action Micro-Step Decomposition)
    // =========================================================================
    if (url.pathname === "/api/split-task" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const task = body.task || "Study session";
        const answers = body.surveyAnswers || {};
        const context = body.context || "";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";

        const fallbackSteps = lang === "es"
          ? [
            `DEFINE el objetivo específico y los materiales esenciales para este bloque de '${task}'.`,
            `ANALIZA el primer concepto central identificando sus definiciones y relaciones clave.`,
            `DESARROLLA la primera sección o ejercicio aplicando el método central del tema.`,
            `PAUSA SOMÁTICA: Aparta la vista de la pantalla, bebe agua y estira los brazos durante 3 minutos.`,
            `EJECUTA la segunda fase de práctica o redacción consolidando los conceptos trabajados.`,
            `VERIFICA tus resultados y escribe un breve resumen de validación final.`
          ]
          : [
            `DEFINE the specific objective and essential materials needed for this '${task}' block.`,
            `ANALYZE the first core concept by identifying key definitions and their relationships.`,
            `DEVELOP the first section or exercise applying the central methods of the topic.`,
            `SOMATIC PAUSE: Look away from the screen, drink water, and stretch your arms for 3 minutes.`,
            `EXECUTE the second practice or drafting phase while consolidating the concepts covered.`,
            `VERIFY your results and write a concise final validation summary.`
          ];

        try {
          const pauseTag = lang === "es" ? '"PAUSA SOMÁTICA:"' : '"SOMATIC PAUSE:"';
          const sys = `You are NeuroSynk's Executive Planning Architect.
Break down the goal "${task}" into exactly 4 to 6 sequential, hyper-specific, practical steps strictly in ${langName}.
MANDATORY RULES:
1. Every step MUST begin with an ACTION VERB IN ALL CAPS in ${langName}.
2. Include at least 1 intermediate ${pauseTag} step for brief visual/physical recovery.
3. Content must be tailored specifically to "${task}", never generic.
4. Respond ONLY with valid JSON containing the key "steps": array of strings strictly in ${langName}.`;

          const prompt = `Language: ${langName}\nGoal: "${task}"\nUser survey answers: ${JSON.stringify(answers)}\nAdditional context: ${context}`;
          const { text, provider } = await callAIModelWithMeta(prompt, sys, env, request, 0.7, 2048, body.apiKey);
          const data = extractJsonFromText(text);
          const rawSteps = data?.steps || data?.pasos || data?.micro_steps || (Array.isArray(data) ? data : null);
          if (Array.isArray(rawSteps) && rawSteps.length >= 2) {
            const normalized = rawSteps.map(normalizeStepItem).filter(Boolean);
            if (normalized.length >= 2) {
              return jsonWithProvider({ steps: normalized }, provider);
            }
          }
        } catch (e) {
          console.warn("[Worker /api/split-task fallback]:", e);
        }

        return jsonWithProvider({ steps: fallbackSteps }, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: STEP CELEBRATION (Verbal Dopaminergic Reinforcement)
    // =========================================================================
    if (url.pathname === "/api/step-celebration" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const completed = body.completedStep || "Step";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";
        const clean = completed.replace(/^(\d+\.?\s*|[-•*]\s*)/, '').trim();
        const match = clean.match(/^([A-ZÁÉÍÓÚÑ]{3,})\s+(.*)/i);
        const fallback = lang === "es"
          ? (match ? `¡Excelente avance al ${match[1].toLowerCase()} ${match[2].slice(0, 35)}! Sigamos con ese ritmo.` : `¡Paso completado con éxito! Vamos por el siguiente objetivo.`)
          : (match ? `Great job completing ${match[1].toLowerCase()} ${match[2].slice(0, 35)}! Keep that momentum going.` : `Step completed successfully! Let's move on to the next target.`);

        try {
          const sys = `You are FocusBud from NeuroSynk. The user just completed a micro-step.
Write a brief, enthusiastic, warm, and motivating sentence strictly in ${langName} (maximum 12 words) acknowledging the specific action mastered.
No quotes, no asterisks.`;
          const { text, provider } = await callAIModelWithMeta(`Language: ${langName} | Completed step: "${completed}"`, sys, env, request, 0.8, 512, body.apiKey);
          const cleanText = text.replace(/["*]/g, '').trim();
          if (cleanText.length > 5) {
            return jsonWithProvider({ phrase: cleanText }, provider);
          }
        } catch { }

        return jsonWithProvider({ phrase: fallback }, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: SUBDIVIDE STEP (Atomic Cognitive Rescue)
    // =========================================================================
    if (url.pathname === "/api/subdivide-step" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const parent = body.parentStep || "Active step";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";
        const fallback = lang === "es"
          ? [
            "TOMA tu lápiz o coloca el cursor directamente en tu espacio de trabajo.",
            "UBICA únicamente el primer renglón o concepto introductorio.",
            "ESCRIBE la primera palabra clave para romper la inercia inicial."
          ]
          : [
            "PICK UP your pen or place your cursor directly in your workspace.",
            "LOCATE just the very first line or introductory concept.",
            "WRITE the first keyword to break initial inertia."
          ];

        try {
          const sys = `You are NeuroSynk's Executive Rescue Specialist.
The user feels stuck or overwhelmed by this step: "${parent}".
Break this step into exactly 3 atomic nano-steps strictly in ${langName}, each executable in under 60 seconds.
Every nano-step MUST start with an ACTION VERB IN ALL CAPS in ${langName}.
Respond ONLY in JSON with the key "subSteps": array of 3 strings in ${langName}.`;
          const { text, provider } = await callAIModelWithMeta(`Language: ${langName} | Blocked step: "${parent}"`, sys, env, request, 0.7, 1024, body.apiKey);
          const data = extractJsonFromText(text);
          const rawSub = data?.subSteps || data?.steps || data?.nanoSteps || (Array.isArray(data) ? data : null);
          if (Array.isArray(rawSub) && rawSub.length >= 2) {
            const normalized = rawSub.map(normalizeStepItem).filter(Boolean).slice(0, 4);
            if (normalized.length >= 2) {
              return jsonWithProvider({ subSteps: normalized }, provider);
            }
          }
        } catch { }

        return jsonWithProvider({ subSteps: fallback }, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: MUSE WONDER DECOMPOSE
    // =========================================================================
    if (url.pathname === "/api/meta/muse-wonder/decompose" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const task = body.task || "Current task";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";
        const fallback = {
          nanoSteps: lang === "es"
            ? [
              `DEFINE la primera palabra clave o concepto inicial de "${task}".`,
              'ABRE tu documento o cuaderno y escribe una sola oración introductoria.',
              'AVANZA con el primer párrafo sin juzgar la perfección; cuidamos tu flujo.'
            ]
            : [
              `DEFINE the first keyword or starting concept of "${task}".`,
              'OPEN your document or notebook and write a single introductory sentence.',
              'ADVANCE through the first paragraph without judging perfection; we will protect your flow.'
            ],
          estimatedSecondsPerStep: 45
        };

        try {
          const sys = `You are NeuroSynk's Executive Rescue Architect. Decompose the task "${task}" into 3 nano-steps strictly in ${langName} executable in under 60 seconds each.
Every nano-step MUST start with an ACTION VERB IN ALL CAPS in ${langName}.
Respond ONLY with JSON containing keys "nanoSteps" (array of 3 strings in ${langName}) and "estimatedSecondsPerStep" (number 30 to 60).`;
          const { text, provider } = await callAIModelWithMeta(`Language: ${langName} | Task: "${task}"`, sys, env, request, 0.7, 1024, body.apiKey);
          const data = extractJsonFromText(text);
          const rawNano = data?.nanoSteps || data?.steps || data?.subSteps || (Array.isArray(data) ? data : null);
          if (Array.isArray(rawNano) && rawNano.length > 0) {
            const normalized = rawNano.map(normalizeStepItem).filter(Boolean);
            if (normalized.length > 0) {
              return jsonWithProvider({
                nanoSteps: normalized,
                estimatedSecondsPerStep: data.estimatedSecondsPerStep || 45
              }, provider);
            }
          }
        } catch { }

        return jsonWithProvider(fallback, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: MUSE SPARK STREAM (Proactive Streaming Intervention)
    // =========================================================================
    if (url.pathname === "/api/meta/muse-spark/stream" && request.method === "POST") {
      try {
        const payload: any = await request.json();
        const lang = payload.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";
        let fallback = lang === "es"
          ? 'MANTÉN tu ritmo. Respira profundo 3 segundos y sigue enfocado.'
          : 'MAINTAIN your pace. Take a 3-second deep breath and stay focused.';
        if (payload.perclos > 25 || payload.fatigueScore > 50) {
          fallback = lang === "es"
            ? 'DESCANSA la vista 20 segundos lejos de la pantalla. Cuidamos tu energía.'
            : 'REST your eyes 20 seconds away from the screen. Protecting your energy.';
        } else if (payload.postureScore > 40) {
          fallback = lang === "es"
            ? 'ALINEA tus hombros y eleva la barbilla. Buena postura da claridad.'
            : 'ALIGN your shoulders and lift your chin. Good posture sharpens clarity.';
        }

        let reply = fallback;
        try {
          const sys = `You are FocusBud from NeuroSynk. Your user is working on "${payload.currentTask}".
Current biometric metrics: PERCLOS: ${payload.perclos || 0}%, Fatigue: ${payload.fatigueScore || 0}%, Postural strain: ${payload.postureScore || 0}%, State: ${payload.cognitiveClass || 'Study'}.
Generate an empathetic, direct verbal intervention strictly in ${langName} (maximum 12 words) starting with an ACTION VERB IN ALL CAPS in ${langName} to guide their attention or posture.
No quotes and no meta-commentary.`;
          const text = await callAIModel(`Language: ${langName} | Brief intervention`, sys, env, request, 0.7, 550);
          const clean = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/[*_#"`]/g, '').trim();
          if (clean.length > 5 && !/Starts with an? uppercase|Need to consider:|Count:\s*\d|User prompt:/i.test(clean)) {
            reply = clean;
          }
        } catch { }

        // Stream the response back in chunks
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            const words = reply.split(" ");
            let i = 0;
            const interval = setInterval(() => {
              if (i < words.length) {
                controller.enqueue(encoder.encode((i > 0 ? " " : "") + words[i]));
                i++;
              } else {
                clearInterval(interval);
                controller.close();
              }
            }, 30);
          }
        });

        return new Response(stream, {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
            "Transfer-Encoding": "chunked"
          }
        });
      } catch {
        return new Response("MANTÉN tu enfoque. Avanzamos paso a paso.", { headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: CHAT (Co-Presence Mentor with Biometric Telemetry)
    // =========================================================================
    if (url.pathname === "/api/chat" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const message = body.message || (Array.isArray(body.messages) ? body.messages[body.messages.length - 1]?.content : '') || "Hello";
        const currentStep = body.currentStep || "Current step";
        const taskContext = body.taskContext || "";
        const telemetry = body.telemetry;
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";

        try {
          let sys = `You are NeuroSynk's Co-Presence Mentor powered by Google Gemini.
The user is focused on: "${taskContext}".
Current step: "${currentStep}".
Reply in under 28 words strictly in ${langName}, directly, empathetically, and motivatingly.
ALWAYS start with an ACTION VERB IN ALL CAPS in ${langName} focused on immediate action.
No complex formatting or long lists.`;

          if (telemetry && typeof telemetry === 'object') {
            const state = String(telemetry.cognitiveState || '').toUpperCase();
            const focus = Number(telemetry.focusScore ?? 100);
            const stress = Number(telemetry.stressLevel ?? 0);

            if (state.includes('FATIGUE') || state.includes('FATIGA') || focus < 35) {
              sys += `\n[DETECTED STATE: COGNITIVE FATIGUE (Focus ${focus}%)]. The user is tired. Respond with extreme calm and gentleness in ${langName}.`;
            } else if (state.includes('STRAIN') || state.includes('OVERSTIM') || state.includes('AGOBIO') || stress > 70) {
              sys += `\n[DETECTED STATE: OVERLOAD / STRAIN (Tension ${stress}%)]. Act as a calming somatic anchor in ${langName}.`;
            } else if (state.includes('FLOW') || focus > 80) {
              sys += `\n[DETECTED STATE: DEEP FLOW]. Reply in UNDER 12 DIRECT WORDS in ${langName} to protect their concentration.`;
            } else if (state.includes('DISTRA') || focus < 50) {
              sys += `\n[DETECTED STATE: DISTRACTION]. Gently guide attention back to the active step in ${langName}.`;
            }
          }

          const prompt = `Language: ${langName} | User question: "${message}"`;
          const { text, provider } = await callAIModelWithMeta(prompt, sys, env, request, 0.7, 512, body.apiKey);
          const cleanText = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/[*_#]/g, '').trim().replace(/^["']|["']$/g, '').trim();
          if (cleanText.length > 3) {
            return jsonWithProvider({ reply: cleanText }, provider);
          }
        } catch (e) {
          console.warn("[Worker /api/chat fallback]:", e);
        }

        return jsonWithProvider({
          reply: lang === "es"
            ? "AVANZA con el primer detalle de este paso. Estamos juntos en este sprint."
            : "ADVANCE through the first detail of this step. We are in this sprint together."
        }, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: SESSION DEBRIEF (Cognitive Wrap-Up & Reflection)
    // =========================================================================
    if (url.pathname === "/api/session-debrief" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const task = body.task || "Work Session";
        const completed = body.completedStepsCount || 0;
        const total = body.totalStepsCount || 0;
        const focus = body.averageFocus || 80;
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";
        const fallback = lang === "es"
          ? `SESIÓN COMPLETADA: Terminaste ${completed} de ${total} pasos en "${task}". Tu enfoque promedio se mantuvo en ${focus}%. Excelente constancia. Toma 5 minutos para estirar y descansar la vista.`
          : `SESSION COMPLETE: You finished ${completed} of ${total} steps on "${task}". Your average focus stayed at ${focus}%. Outstanding persistence. Take 5 minutes to stretch and rest your eyes.`;

        try {
          const sys = `You are NeuroSynk's Mentor. Write a concise closing debrief strictly in ${langName} (maximum 45 words) covering pace balance, completed steps, and a somatic recovery recommendation.`;
          const { text, provider } = await callAIModelWithMeta(`Language: ${langName} | Task: "${task}", Steps: ${completed}/${total}, Average focus: ${focus}%`, sys, env, request, 0.7, 512, body.apiKey);
          const cleanText = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/[*_#]/g, '').trim().replace(/^["']|["']$/g, '').trim();
          if (cleanText.length > 10) {
            return jsonWithProvider({ debrief: cleanText }, provider);
          }
        } catch { }

        return jsonWithProvider({ debrief: fallback }, "static-fallback");
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: ERGONOMIC / BIOMECHANICAL CALIBRATION (Edge Privacy)
    // =========================================================================
    if (url.pathname === "/api/meta/sam/calibrate") {
      let body: any = {};
      if (request.method === "POST") {
        try {
          body = await request.json();
        } catch { }
      }
      const headTiltAngle = typeof body.rollAngle === "number" ? Math.round(body.rollAngle * 10) / 10 : 0;
      const shoulderRaw = typeof body.shoulderAngle === "number" ? body.shoulderAngle : 180;
      const shoulderDeviation = Math.min(45, Math.abs(180 - shoulderRaw));
      const shoulderAlignmentScore = Math.max(55, Math.min(100, Math.round(100 - shoulderDeviation * 1.2)));
      const stressLevel = typeof body.stressLevel === "number" ? body.stressLevel : 12;
      const clutterScore = Math.max(5, Math.min(60, Math.round(stressLevel * 0.4 + 8)));
      const distanceMetric = Math.abs(headTiltAngle) > 15 ? "TOO_CLOSE" : "OPTIMAL";

      const recommendations: string[] = [];
      if (Math.abs(headTiltAngle) > 8) {
        recommendations.push(`Gently straighten your neck tilt (${headTiltAngle}°) to release cervical tension.`);
      } else {
        recommendations.push("Eye line aligned with the top third of your monitor.");
      }
      if (shoulderAlignmentScore < 85) {
        recommendations.push("Level both shoulders and rest your forearms to sustain your Flow state.");
      } else {
        recommendations.push("Shoulders level and ergonomic workspace ready for your sprint.");
      }

      return Response.json({
        provider: "local-edge-biomechanical",
        isCalibrated: shoulderAlignmentScore >= 75 && Math.abs(headTiltAngle) <= 15,
        distanceMetric,
        headTiltAngle,
        shoulderAlignmentScore,
        clutterScore,
        recommendations
      }, { headers: CORS_HEADERS });
    }

    // =========================================================================
    // API: BRIAN TRACY 50 IDEAS & TASK FLOW DIAGRAM (NeuroSynk Studio)
    // =========================================================================
    if (url.pathname === "/api/brian-tracy-50" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const goal = cleanConversationalGoal(body.goal || "Study");
        const method = body.method || "Active practice";
        const blocker = body.blocker || "Inertia";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";

        try {
          const sys = `You are Brian Tracy's Executive Problem-Solving Engine inside NeuroSynk.
Generate a JSON object with key "ideas": an array of 20 high-impact, ultra-concrete ways to execute "${goal}" using "${method}" and overcoming "${blocker}" strictly in ${langName}.
Each item must have: {"id": number, "text": string (in ${langName}), "category": "quick_win"|"pareto_20"|"unblocker"|"creative_leap", "effort": 1..5, "impact": 1..5}.
Respond ONLY with valid JSON.`;

          const { text, provider } = await callAIModelWithMeta(
            `Goal: "${goal}" | Method: "${method}" | Blocker: "${blocker}" | Language: ${langName}`,
            sys,
            env,
            request,
            0.65,
            2048,
            body.apiKey
          );
          const data = extractJsonFromText(text);
          if (data && Array.isArray(data.ideas) && data.ideas.length > 0) {
            return jsonWithProvider({ ideas: data.ideas }, provider);
          }
        } catch (err) {
          console.warn("[Worker /api/brian-tracy-50 fallback]:", err);
        }

        return jsonWithProvider({ ideas: [] }, "static-fallback");
      } catch {
        return Response.json({ ideas: [] }, { headers: CORS_HEADERS });
      }
    }

    if (url.pathname === "/api/task-flow-diagram" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const goal = cleanConversationalGoal(body.goal || "Study");
        const method = body.method || "Active practice";
        const blocker = body.blocker || "Inertia";
        const lang = body.language === "en" ? "en" : "es";
        const langName = lang === "es" ? "Spanish (Español)" : "English";

        try {
          const sys = `You are NeuroSynk's Visual Systems Architect.
Create a 5-node execution flow diagram strictly in ${langName} for Goal="${goal}", Method="${method}", Blocker="${blocker}".
Respond ONLY with valid JSON matching:
{
  "title": "string in ${langName}",
  "nodes": [
    { "id": "n1", "label": "short title in ${langName}", "detail": "1 concrete sentence in ${langName}", "phase": "root", "estimatedMinutes": 3 },
    { "id": "n2", "label": "short title in ${langName}", "detail": "1 concrete sentence in ${langName}", "phase": "preparation", "estimatedMinutes": 4 },
    { "id": "n3", "label": "short title in ${langName}", "detail": "1 concrete sentence in ${langName}", "phase": "unblocker", "estimatedMinutes": 5 },
    { "id": "n4", "label": "short title in ${langName}", "detail": "1 concrete sentence in ${langName}", "phase": "execution", "estimatedMinutes": 15 },
    { "id": "n5", "label": "short title in ${langName}", "detail": "1 concrete sentence in ${langName}", "phase": "deliverable", "estimatedMinutes": 5 }
  ],
  "edges": [
    { "from": "n1", "to": "n2" },
    { "from": "n2", "to": "n3" },
    { "from": "n3", "to": "n4" },
    { "from": "n4", "to": "n5" }
  ],
  "criticalPath": ["n1", "n3", "n4", "n5"]
}`;

          const { text, provider } = await callAIModelWithMeta(
            `Goal: "${goal}" | Method: "${method}" | Blocker: "${blocker}" | Language: ${langName}`,
            sys,
            env,
            request,
            0.5,
            2048,
            body.apiKey
          );
          const data = extractJsonFromText(text);
          if (data && Array.isArray(data.nodes) && data.nodes.length > 0) {
            return jsonWithProvider(data, provider);
          }
        } catch (err) {
          console.warn("[Worker /api/task-flow-diagram fallback]:", err);
        }

        return jsonWithProvider({ nodes: [] }, "static-fallback");
      } catch {
        return Response.json({ nodes: [] }, { headers: CORS_HEADERS });
      }
    }

    // =========================================================================
    // API: MODEL INFO
    // =========================================================================
    if (url.pathname === "/api/model-info") {
      return Response.json({
        model_name: "NeuroSynk Definitive Pure AI Core v3.0",
        version: "3.0.0-puro-real",
        architecture: "Dense-64 (BN) -> Dense-32 (BN) -> Dense-16 -> Softmax-6",
        input_dimensions: 12,
        output_classes: 6,
        samples_count: 10739,
        accuracy: "93.64%",
        loss: "0.1842",
        classes: [
          "NORMAL STUDY / NEUTRAL",
          "DEEP FOCUS (FLOW)",
          "DISTRACTION",
          "FATIGUE",
          "OVERSTIMULATION",
          "POSTURAL STRAIN"
        ]
      }, { headers: CORS_HEADERS });
    }

    // =========================================================================
    // STATIC ASSETS FALLBACK (Vite SPA)
    // =========================================================================
    return env.ASSETS.fetch(request);
  }
};
