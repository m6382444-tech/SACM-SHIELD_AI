/**
 * ScamShield AI - Gemini API Integration Engine
 * Uses a local Gemini API key (from window.GEMINI_LOCAL_CONFIG or browser localStorage)
 * to analyze SMS, WhatsApp, Email, QR payloads, Screenshots, and Fraud Incidents,
 * with automatic fallback to ClientEngine when unconfigured or unreachable.
 */
(function (window) {
  'use strict';

  const STORAGE_KEY = 'scamshield_gemini_api_key';
  const STORAGE_MODEL = 'scamshield_gemini_model';
  const DEFAULT_MODEL = 'gemini-3.8-flash';
  const FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest'];
  const DEPRECATED_MODELS = new Set(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash']);
  const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

  function getConfig() {
    const localCfg = window.GEMINI_LOCAL_CONFIG || {};
    let storedKey = '';
    let storedModel = '';
    try {
      storedKey = (localStorage.getItem(STORAGE_KEY) || '').trim();
      storedModel = (localStorage.getItem(STORAGE_MODEL) || '').trim();
      if (DEPRECATED_MODELS.has(storedModel)) {
        storedModel = DEFAULT_MODEL;
        localStorage.setItem(STORAGE_MODEL, DEFAULT_MODEL);
      }
    } catch (e) {}

    const fileKey = typeof localCfg.apiKey === 'string' ? localCfg.apiKey.trim() : '';
    let fileModel = typeof localCfg.model === 'string' ? localCfg.model.trim() : '';
    if (DEPRECATED_MODELS.has(fileModel)) fileModel = DEFAULT_MODEL;

    return {
      apiKey: storedKey || fileKey,
      model: storedModel || fileModel || DEFAULT_MODEL,
      source: storedKey ? 'localStorage' : (fileKey ? 'geminiConfig.local.js' : 'none')
    };
  }

  function isConfigured() {
    return Boolean(getConfig().apiKey);
  }

  function saveConfig(apiKey, model) {
    try {
      const cleanKey = (apiKey || '').trim();
      const cleanModel = (model || DEFAULT_MODEL).trim();
      if (cleanKey) {
        localStorage.setItem(STORAGE_KEY, cleanKey);
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
      localStorage.setItem(STORAGE_MODEL, cleanModel);
    } catch (e) {}
  }

  function clearConfig() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(STORAGE_MODEL);
    } catch (e) {}
  }

  function clampNumber(val, min, max, fallback) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function extractJson(text) {
    if (!text) throw new Error('Empty response from Gemini API');
    const trimmed = text.trim();
    try {
      return JSON.parse(trimmed);
    } catch (e) {
      const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenced && fenced[1]) {
        return JSON.parse(fenced[1].trim());
      }
      const firstBrace = trimmed.indexOf('{');
      const lastBrace = trimmed.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      }
      throw new Error('Could not parse JSON from Gemini response');
    }
  }

  async function callGemini(parts, cfgOverride, options = {}) {
    const cfg = cfgOverride || getConfig();
    if (!cfg.apiKey) {
      throw new Error('Gemini API key is not configured');
    }

    const modelsToTry = options.allowModelFallback === false
      ? [cfg.model]
      : [cfg.model, ...FALLBACK_MODELS.filter(m => m !== cfg.model)];
    const timeoutMs = options.timeoutMs || 20000;
    const thinkingLevel = options.thinkingLevel || 'LOW';
    let lastError = null;

    for (const modelName of modelsToTry) {
      const endpoint = `${API_BASE}/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller
        ? setTimeout(() => controller.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
        : null;

      try {
        const generationConfig = { responseMimeType: 'application/json' };
        if (modelName.startsWith('gemini-3')) {
          generationConfig.thinkingConfig = { thinkingLevel };
        }

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller ? controller.signal : undefined,
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig
          })
        });

        const data = await response.json().catch(() => ({}));
        if (response.ok) {
          const textPart =
            data &&
            data.candidates &&
            data.candidates[0] &&
            data.candidates[0].content &&
            Array.isArray(data.candidates[0].content.parts) &&
            data.candidates[0].content.parts.map(p => p.text || '').join('');

          return {
            parsed: extractJson(textPart),
            modelUsed: modelName
          };
        }

        const msg = (data && data.error && data.error.message) || `Gemini API HTTP ${response.status}`;
        lastError = new Error(msg);
        const canFallback = response.status === 503 || response.status === 429 || response.status === 404 || /high demand|unavailable|try again|no longer available/i.test(msg);
        if (!canFallback) {
          throw lastError;
        }
      } catch (err) {
        if (err && err.name === 'AbortError') {
          lastError = new Error(`Gemini API timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`);
        } else {
          lastError = err instanceof Error ? err : new Error(String(err));
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    throw lastError || new Error('Gemini API request failed');
  }

  function buildVerdictPrompt(channel, payload) {
    return [
      'You are ScamShield AI, an expert digital fraud, phishing, and scam detection engine.',
      `Analyze the following ${channel} submission and return ONLY valid JSON matching this exact schema:`,
      '{',
      '  "isScam": boolean,',
      '  "threatLevel": "CRITICAL" | "HIGH" | "MEDIUM" | "SAFE",',
      '  "riskScore": number (0 to 100),',
      '  "scamType": string (concise category name),',
      '  "componentProbabilities": {',
      '    "overallScamProbability": number (0-100),',
      '    "urgencyLinguisticProbability": number (0-100),',
      '    "entityImpersonationProbability": number (0-100),',
      '    "linkDeceptionProbability": number (0-100),',
      '    "credentialHarvestingRisk": number (0-100)',
      '  },',
      '  "redFlags": [{ "title": string, "description": string }],',
      '  "safetyAdvice": [string],',
      '  "narratorScripts": { "en": string, "hi": string }',
      '}',
      'Keep narratorScripts concise (1-2 sentences) suitable for text-to-speech.',
      'Submission data:',
      JSON.stringify(payload, null, 2)
    ].join('\n');
  }

  function buildIncidentPrompt(problemText) {
    return [
      'You are ScamShield AI, an emergency cyber-fraud incident responder.',
      'Analyze the victim narrative below and return ONLY valid JSON matching this exact schema:',
      '{',
      '  "detectedCategory": string,',
      '  "hasFinancialLoss": boolean,',
      '  "detectedAmount": string (e.g. "15,000" or "Undetermined / Not specified"),',
      '  "componentProbabilities": {',
      '    "overallScamProbability": number (0-100),',
      '    "financialLossProbability": number (0-100),',
      '    "identityTheftProbability": number (0-100),',
      '    "deviceCompromiseProbability": number (0-100),',
      '    "urgencySeverityProbability": number (0-100)',
      '  },',
      '  "suspectsFound": {',
      '    "phones": [string],',
      '    "upiIds": [string],',
      '    "links": [string]',
      '  },',
      '  "recoveryRoadmap": [',
      '    { "stepNumber": number, "title": string, "severity": "CRITICAL" | "HIGH" | "MEDIUM", "icon": string, "instructions": [string] }',
      '  ],',
      '  "recommendedNextStep": string',
      '}',
      'Victim narrative:',
      problemText
    ].join('\n');
  }

  function normalizeVerdict(aiData, fallback, channel, model) {
    const base = fallback || {};
    const riskScore = +clampNumber(aiData.riskScore, 0, 100, base.riskScore || 0).toFixed(1);
    const threatLevel = ['CRITICAL', 'HIGH', 'MEDIUM', 'SAFE'].includes(aiData.threatLevel)
      ? aiData.threatLevel
      : (riskScore >= 75 ? 'CRITICAL' : (riskScore >= 50 ? 'HIGH' : (riskScore >= 25 ? 'MEDIUM' : 'SAFE')));
    const isScam = typeof aiData.isScam === 'boolean' ? aiData.isScam : riskScore >= 50;

    const rawFlags = Array.isArray(aiData.redFlags) ? aiData.redFlags : (base.redFlags || []);
    const redFlags = rawFlags
      .filter(f => f && (f.title || f.description))
      .map(f => ({
        title: String(f.title || 'Risk Indicator'),
        description: String(f.description || '')
      }));

    const safetyAdvice = Array.isArray(aiData.safetyAdvice) && aiData.safetyAdvice.length
      ? aiData.safetyAdvice.map(String)
      : (base.safetyAdvice || []);

    const cpSource = aiData.componentProbabilities && typeof aiData.componentProbabilities === 'object'
      ? aiData.componentProbabilities
      : (base.componentProbabilities || {});
    const componentProbabilities = {};
    for (const [k, v] of Object.entries(cpSource)) {
      componentProbabilities[k] = +clampNumber(v, 0, 100, 0).toFixed(1);
    }

    const narratorScripts = Object.assign(
      {},
      base.narratorScripts || {},
      aiData.narratorScripts && typeof aiData.narratorScripts === 'object' ? aiData.narratorScripts : {}
    );
    if (!narratorScripts.en) {
      narratorScripts.en = isScam
        ? `Warning! Scam detected with a ${riskScore}% risk score.`
        : `Verified low risk with a ${riskScore}% risk score.`;
    }

    return Object.assign({}, base, {
      success: true,
      channel: base.channel || channel,
      isScam,
      threatLevel,
      riskScore,
      scamType: aiData.scamType || base.scamType || 'Gemini AI Fraud Analysis',
      componentProbabilities,
      redFlags,
      safetyAdvice,
      narratorScripts,
      engineUsed: `Gemini AI (${model})`
    });
  }

  function normalizeIncident(aiData, fallback, model) {
    const base = fallback || {};
    const suspects = aiData.suspectsFound || {};
    const baseSuspects = base.suspectsFound || {};
    const cp = aiData.componentProbabilities || base.componentProbabilities || {};

    return Object.assign({}, base, {
      success: true,
      detectedCategory: aiData.detectedCategory || base.detectedCategory,
      hasFinancialLoss: typeof aiData.hasFinancialLoss === 'boolean' ? aiData.hasFinancialLoss : base.hasFinancialLoss,
      detectedAmount: aiData.detectedAmount || base.detectedAmount,
      componentProbabilities: {
        overallScamProbability: +clampNumber(cp.overallScamProbability, 0, 100, 90).toFixed(1),
        financialLossProbability: +clampNumber(cp.financialLossProbability, 0, 100, 50).toFixed(1),
        identityTheftProbability: +clampNumber(cp.identityTheftProbability, 0, 100, 40).toFixed(1),
        deviceCompromiseProbability: +clampNumber(cp.deviceCompromiseProbability, 0, 100, 30).toFixed(1),
        urgencySeverityProbability: +clampNumber(cp.urgencySeverityProbability, 0, 100, 60).toFixed(1)
      },
      suspectsFound: {
        phones: Array.isArray(suspects.phones) ? suspects.phones : (baseSuspects.phones || []),
        upiIds: Array.isArray(suspects.upiIds) ? suspects.upiIds : (baseSuspects.upiIds || []),
        links: Array.isArray(suspects.links) ? suspects.links : (baseSuspects.links || [])
      },
      recoveryRoadmap: Array.isArray(aiData.recoveryRoadmap) && aiData.recoveryRoadmap.length
        ? aiData.recoveryRoadmap
        : (base.recoveryRoadmap || []),
      recommendedNextStep: aiData.recommendedNextStep || base.recommendedNextStep,
      engineUsed: `Gemini AI (${model})`
    });
  }

  async function analyzeWithFallback(route, payload, fallbackResult) {
    const cfg = getConfig();
    if (!cfg.apiKey) {
      return Object.assign({}, fallbackResult, { engineUsed: 'Local Heuristic Engine' });
    }

    const routeMap = {
      '/api/verify/text': 'SMS',
      '/api/verify/whatsapp': 'WHATSAPP',
      '/api/verify/email': 'EMAIL',
      '/api/verify/qr': 'QR',
      '/api/verify/image': 'IMAGE',
      '/api/incident/analyze': 'INCIDENT'
    };

    const channel = routeMap[route];
    if (!channel) {
      return Object.assign({}, fallbackResult, { engineUsed: 'Local Heuristic Engine' });
    }

    try {
      if (channel === 'INCIDENT') {
        const { parsed, modelUsed } = await callGemini([{ text: buildIncidentPrompt(payload.problemText || '') }], cfg);
        return normalizeIncident(parsed, fallbackResult, modelUsed);
      }

      const cleanPayload = Object.assign({}, payload);
      const parts = [];
      if (cleanPayload.imageBase64 && cleanPayload.imageMimeType) {
        parts.push({
          inlineData: {
            mimeType: cleanPayload.imageMimeType,
            data: cleanPayload.imageBase64
          }
        });
        delete cleanPayload.imageBase64;
        delete cleanPayload.imageMimeType;
      }
      parts.unshift({ text: buildVerdictPrompt(channel, cleanPayload) });

      const { parsed, modelUsed } = await callGemini(parts, cfg);
      return normalizeVerdict(parsed, fallbackResult, channel, modelUsed);
    } catch (err) {
      console.warn('GeminiEngine fallback to ClientEngine:', err);
      return Object.assign({}, fallbackResult, {
        engineUsed: 'Local Heuristic Engine (Gemini Fallback)',
        geminiError: err.message
      });
    }
  }

  async function testConnection(apiKey, model) {
    const cfg = {
      apiKey: (apiKey || getConfig().apiKey || '').trim(),
      model: (model || getConfig().model || DEFAULT_MODEL).trim()
    };
    if (!cfg.apiKey) {
      throw new Error('Please enter a Gemini API key first.');
    }
    const res = await callGemini(
      [{ text: 'Return ONLY JSON: {"ok": true, "service": "ScamShield AI"}' }],
      cfg,
      { timeoutMs: 12000 }
    );
    return res;
  }

  window.GeminiEngine = {
    getConfig,
    isConfigured,
    saveConfig,
    clearConfig,
    analyzeWithFallback,
    testConnection
  };
})(window);
