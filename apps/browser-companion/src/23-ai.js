/* PrepFlow — advanced AI writing refinement.
   In this prototype the "provider" is a clearly-labeled deterministic
   simulation that runs locally: no network calls happen. In production
   this layer calls the configured remote AI service after disclosure,
   and it is strictly optional — core dictation never depends on it. */
"use strict";

PF.AI = {
  providerLabel: "Simulated AI provider (deterministic demo)",
  providerNote:
    "This prototype implements the AI layer as a local, deterministic simulation so nothing leaves your device. " +
    "In the production build this action sends the recognized transcript text — never raw audio — to the configured AI provider, " +
    "after the disclosure shown below.",

  _esc: (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),

  /* whole-phrase/word replacement with rough case-shape preservation */
  _wordRepl(text, pairs) {
    const sorted = pairs.slice().sort((a, b) => b[0].length - a[0].length);
    for (const [from, to] of sorted) {
      const re = new RegExp("\\b" + PF.AI._esc(from) + "\\b", "gi");
      text = text.replace(re, (m) => {
        if (/^[A-Z][a-z]/.test(m)) return to.charAt(0).toUpperCase() + to.slice(1);
        if (m === m.toUpperCase() && /[a-z]/.test(to)) return to.toUpperCase();
        return to;
      });
    }
    return text;
  },

  _removeFillers(text) {
    return text
      .replace(/\b(um+|uh+|er+|ah+|hmm+|erm+)\b[ ]*/gi, "")
      .replace(/\b(you know|I mean)[,]?[ ]*/gi, "");
  },

  _fixTypoContractions(text) {
    const map = [
      ["dont", "don't"], ["cant", "can't"], ["wont", "won't"], ["isnt", "isn't"],
      ["arent", "aren't"], ["wasnt", "wasn't"], ["didnt", "didn't"], ["doesnt", "doesn't"],
      ["havent", "haven't"], ["hasnt", "hasn't"], ["wouldnt", "wouldn't"], ["couldnt", "couldn't"],
      ["shouldnt", "shouldn't"], ["thats", "that's"], ["whats", "what's"], ["lets", "let's"],
      ["youre", "you're"], ["theyre", "they're"], ["weve", "we've"], ["ive", "I've"],
      ["im", "I'm"],
    ];
    return PF.AI._wordRepl(text, map);
  },

  _expandContractions(text) {
    text = text.replace(/[\u2019]/g, "'");
    const map = [
      ["don't", "do not"], ["I'm", "I am"], ["can't", "cannot"], ["won't", "will not"],
      ["it's", "it is"], ["that's", "that is"], ["we're", "we are"], ["they're", "they are"],
      ["you're", "you are"], ["I've", "I have"], ["you've", "you have"], ["we've", "we have"],
      ["they've", "they have"], ["isn't", "is not"], ["aren't", "are not"], ["wasn't", "was not"],
      ["weren't", "were not"], ["doesn't", "does not"], ["didn't", "did not"], ["haven't", "have not"],
      ["hasn't", "has not"], ["wouldn't", "would not"], ["couldn't", "could not"], ["shouldn't", "should not"],
      ["let's", "let us"], ["there's", "there is"], ["what's", "what is"], ["who's", "who is"],
      ["I'll", "I will"], ["we'll", "we will"], ["you'll", "you will"], ["they'll", "they will"],
      ["he's", "he is"], ["she's", "she is"],
    ];
    return PF.AI._wordRepl(text, map);
  },

  _contract(text) {
    text = text.replace(/[\u2019]/g, "'");
    const map = [
      ["do not", "don't"], ["I am", "I'm"], ["cannot", "can't"], ["will not", "won't"],
      ["it is", "it's"], ["that is", "that's"], ["we are", "we're"], ["they are", "they're"],
      ["you are", "you're"], ["I have", "I've"], ["we have", "we've"], ["is not", "isn't"],
      ["are not", "aren't"], ["does not", "doesn't"], ["did not", "didn't"], ["have not", "haven't"],
      ["would not", "wouldn't"], ["could not", "couldn't"], ["should not", "shouldn't"],
      ["there is", "there's"], ["I will", "I'll"], ["we will", "we'll"], ["you will", "you'll"],
      ["they will", "they'll"], ["he is", "he's"], ["she is", "she's"],
      ["utilize", "use"], ["purchase", "buy"], ["commence", "start"], ["terminate", "end"],
      ["assist", "help"], ["regarding", "about"], ["currently", "right now"],
    ];
    return PF.AI._wordRepl(text, map);
  },

  _professionalize(text) {
    text = PF.AI._wordRepl(text, [
      ["a lot of", "considerable"], ["lots of", "many"], ["kind of", "somewhat"],
      ["sort of", "somewhat"], ["find out", "determine"], ["look into", "investigate"],
      ["help out", "assist"], ["right now", "currently"], ["get back to you", "respond to you"],
    ]);
    return PF.AI._expandContractions(text);
  },

  _conciseness(text) {
    text = PF.AI._removeFillers(text);
    text = PF.AI._wordRepl(text, [
      ["in order to", "to"], ["due to the fact that", "because"], ["at this point in time", "now"],
      ["at the present time", "now"], ["in the event that", "if"], ["a majority of", "most"],
      ["a number of", "several"], ["is able to", "can"], ["has the ability to", "can"],
      ["for the purpose of", "to"], ["in spite of the fact that", "although"],
      ["with regard to", "regarding"], ["with the exception of", "except"],
      ["it is important to note that", "note that"], ["please be aware that", "note that"],
      ["I would like to", "I want to"], ["find out", "determine"], ["look into", "investigate"],
    ]);
    text = text.replace(/\b(very|really|quite|actually|basically|literally|honestly|seriously|extremely|absolutely)\b[ ]*/gi, "");
    return text;
  },

  _restructure(text) {
    // split run-on sentences at coordinating conjunctions
    let t = text.replace(/, and /g, ". And ").replace(/, but /g, ". But ").replace(/, so /g, ". So ");
    // split into sentences after . ! ? (no lookbehind for older Safari)
    const parts = t.split(/([.!?])\s+/);
    const sentences = [];
    for (let i = 0; i < parts.length; i += 2) {
      const s = (parts[i] + (parts[i + 1] || "")).trim();
      if (s) sentences.push(s);
    }
    // convert explicit enumerations into bullet lists
    const enumStarts = sentences.filter((s) => /^(first|second|third|fourth|finally|next|lastly)[,.]?\s/i.test(s) || /^\d+[.)]\s/.test(s));
    let out;
    if (sentences.length >= 2 && enumStarts.length >= 2) {
      out = sentences
        .map((s) => "- " + s.trim().replace(/^(first|second|third|fourth|finally|next|lastly)[,.]?\s+/i, "").replace(/^\d+[.)]\s+/, ""))
        .join("\n");
    } else {
      // group sentences into short paragraphs of at most 3
      const paras = [];
      for (let i = 0; i < sentences.length; i += 3) paras.push(sentences.slice(i, i + 3).join(" "));
      out = paras.join("\n\n");
    }
    return out;
  },

  actions: [
    { id: "grammar", name: "Grammar & fluency", icon: "spark", desc: "Removes filler words and fixes dictated contractions.",
      fn(t) { return { text: TextStages.normalizeCapitalization(PF.AI._fixTypoContractions(PF.AI._removeFillers(t))), applied: ["filler removal", "contraction fixes", "sentence capitalization"] }; } },
    { id: "professional", name: "Professional tone", icon: "snippet", desc: "Expands contractions and formalizes casual phrasing.",
      fn(t) { return { text: TextStages.normalizeCapitalization(PF.AI._professionalize(t)), applied: ["formal phrasing", "contractions expanded"] }; } },
    { id: "casual", name: "Casual tone", icon: "text", desc: "Contracts formal phrasing into relaxed language.",
      fn(t) { return { text: TextStages.normalizeCapitalization(PF.AI._contract(t)), applied: ["contractions", "casual vocabulary"] }; } },
    { id: "concise", name: "Make it concise", icon: "bolt", desc: "Removes redundancy, hedges and intensifiers.",
      fn(t) { return { text: TextStages.normalizeCapitalization(PF.AI._conciseness(t)), applied: ["redundant phrases replaced", "intensifiers removed"] }; } },
    { id: "restructure", name: "Restructure paragraphs", icon: "text", desc: "Splits run-ons and organizes sentences into paragraphs or lists.",
      fn(t) { return { text: TextStages.normalizeCapitalization(PF.AI._restructure(t)), applied: ["run-on sentences split", "paragraph grouping"] }; } },
  ],

  /* Custom instructions: parses a few intents in the demo; production sends
     the free-form instruction to the AI provider. */
  runCustom(text, instructions) {
    const ins = String(instructions || "");
    const applied = [];
    let t = text;
    const has = (re) => re.test(ins);
    let matched = false;
    if (has(/\b(upper[- ]?case|all caps|shout)\b/i)) { t = t.toUpperCase(); applied.push("uppercase"); matched = true; }
    if (has(/\blower[- ]?case\b/i)) { t = t.toLowerCase(); applied.push("lowercase"); matched = true; }
    if (has(/\bformal|professional\b/i)) { t = PF.AI._professionalize(t); applied.push("professional tone"); matched = true; }
    if (has(/\bcasual\b/i)) { t = PF.AI._contract(t); applied.push("casual tone"); matched = true; }
    if (has(/\bconcise|short|brief|shorten|tighten\b/i)) { t = PF.AI._conciseness(t); applied.push("conciseness"); matched = true; }
    if (has(/\bbullets?|lists?\b/i)) { t = PF.AI._restructure(t); applied.push("restructure"); matched = true; }
    if (has(/\bno contractions|expand contractions\b/i)) { t = PF.AI._expandContractions(t); applied.push("contractions expanded"); matched = true; }
    if (!matched) { t = PF.AI._fixTypoContractions(PF.AI._removeFillers(t)); applied.push("general grammar pass (no keyword matched)"); }
    return {
      text: TextStages.normalizeCapitalization(t),
      applied,
      note: matched ? null :
        "Custom instructions are simulated in this prototype: a few intents (uppercase, lowercase, formal, casual, concise, bullets, no contractions) are recognized deterministically. Production sends the free-form instruction to the AI provider.",
    };
  },

  /* Simulated provider call. Throws a simulated outage when the
     diagnostics toggle is on — the caller must keep core text usable. */
  async refine(actionId, text, customInstructions) {
    await PF.sleep(900);
    if (PF.settings.sim.outage) {
      const err = new Error("AI service unavailable (simulated outage).");
      err.simulatedOutage = true;
      throw err;
    }
    if (actionId === "custom") return this.runCustom(text, customInstructions);
    const action = this.actions.find((a) => a.id === actionId);
    if (!action) throw new Error("Unknown action");
    return action.fn(text);
  },
};

/* ---------- writing profiles (AI subscription entitlement) ---------- */
PF.Profiles = {
  async load() {
    const rows = await PF.store.all("profiles");
    rows.sort((a, b) => (b.is_default ? 1 : 0) - (a.is_default ? 1 : 0) || a.name.localeCompare(b.name));
    return rows;
  },
  async save(profile) {
    const now = Date.now();
    const clean = {
      name: String(profile.name || "").trim(),
      instructions: String(profile.instructions || "").trim(),
      is_default: !!profile.is_default,
      created_at: profile.created_at || now,
      updated_at: now,
    };
    if (!clean.name) throw new Error("Profile name is required");
    if (profile.id) clean.id = profile.id;
    if (clean.is_default) {
      for (const p of await this.load()) if (!profile.id || p.id !== profile.id) { p.is_default = false; await PF.store.put("profiles", p); }
    }
    const id = await PF.store.put("profiles", clean);
    if (!clean.id) clean.id = id;
    return clean;
  },
  async remove(id) { await PF.store.del("profiles", id); },
  async getDefault() { return (await this.load()).find((p) => p.is_default) || null; },
};
