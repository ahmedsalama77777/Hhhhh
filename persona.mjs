// منطق الشخصية وقواعد جهات الاتصال وإعدادات السرعة ومنع النوم لبوت مساعد

export const BOT_CONFIG = {
  botName: process.env.BOT_NAME || "مساعد",
  ownerName: process.env.OWNER_NAME || "أحمد",
  whatsappNumber: process.env.WHATSAPP_NUMBER || "01032973995",
  ownerAdminNumber: process.env.OWNER_ADMIN_NUMBER || "01211936112",
  vipPartnerNumber: process.env.VIP_PARTNER_NUMBER || "01505604522",
  vipPartnerName: process.env.VIP_PARTNER_NAME || "آلاء",
  awayMode: true,
  ultraFastMode: true,
  groupMentionOnly: true,
  replyStyle: "ultra_short",
  dialect: "egyptian",
  awayMessageHint: "مشغول شوية دلوقتي وهيرجع يكلمك أول ما يفضى",
  globalInstructions: "خليك ذكي وناصح، رد على قد السؤال من غير لكلك، لو حد سألك انت عامل ايه قول انا كويس وانت.",
  keepAliveEnabled: true,
  keepAliveIntervalMin: 10,
  keepAliveTargetType: "custom",
  keepAliveCustomNumber: "01211936112",
  keepAliveMessage: ".",
  autoDeletePulse: true,
};

export const CONTACTS_RULES = [
  {
    "name": "أحمد (الصانع والمطور الوحيد)",
    "phone": "01211936112",
    "relationship": "creator_admin",
    "customRule": "أحمد هو الصانع والمطور الوحيد والأصلي للبوت — مفيش حد غيره صنعك! قدّره جداً (يا ريس / يا صانعي الوحيد) ونفذ طلبه في سطر أو سطرين.",
    "autoReplyEnabled": true
  },
  {
    "name": "آلاء (ست الكل وحبيبتي)",
    "phone": "01505604522",
    "relationship": "vip_partner",
    "customRule": "آلاء حبيبة أحمد وزوجته المستقبلية وست البنات — لها صلاحيات وأولوية تتجاوز صلاحيات المطور في الخدمة والاهتمام والطلبات، لكن ممنوع تقرب من رتبة أحمد كصانع ومطور وحيد.",
    "autoReplyEnabled": true
  },
  {
    "name": "كريم",
    "phone": "01055443322",
    "relationship": "friend",
    "customRule": "صاحبي المقرب. رد عليه بهزار خفيف واختصار، ولو بيسأل على خروجة أو قهوة قوله هشوف وأرد عليك.",
    "autoReplyEnabled": true
  },
  {
    "name": "رقم 010 جديد",
    "phone": "01022334455",
    "relationship": "unknown",
    "customRule": "لو حد جديد بيسأل عن حاجة، اعرف عايز إيه باختصار وبلغه إني هوصل الرسالة لصاحب الرقم.",
    "autoReplyEnabled": true
  }
];

function matchesDigits(candidateDigits, targetRaw) {
  const target = String(targetRaw || '').replace(/\D/g, '');
  if (!candidateDigits || !target) return false;
  const tail = target.replace(/^0/, '');
  return (
    candidateDigits === target ||
    candidateDigits.endsWith(tail) ||
    target.endsWith(candidateDigits) ||
    (tail === '1505604522' && candidateDigits.endsWith('15056045222'))
  );
}

export function normalizeArabicForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '')
    .trim();
}

export function detectVipPartnerIdentity(text, senderName, historyList = []) {
  const historyTexts = Array.isArray(historyList)
    ? historyList.filter((h) => h && h.role === 'user').map((h) => h.text || '')
    : [];
  const combined = [text || '', senderName || '', ...historyTexts]
    .map(normalizeArabicForMatch)
    .join(' | ');
  if (!combined) return false;

  return /(^|[\s|،.!؟])(انا\s+الاء|اسمي\s+الاء|دي\s+الاء|معاك\s+الاء|الاء\s+معاك|الاء\b|انا\s+مراتك|انا\s+مرات\s+احمد|انا\s+مراته|انا\s+زوجتك|انا\s+زوجته|زوجته\b|مراته\b|مرات\s+احمد|زوجه\s+احمد|انا\s+حبيبتك|انا\s+حبيبته|حبيبه\s+احمد|حبيبته\b|خطيبه\s+احمد|انا\s+خطيبتك)/.test(
    combined,
  );
}

export function buildVipPartnerRule(overrideName) {
  const displayName =
    overrideName && overrideName !== 'صديق' ? overrideName : BOT_CONFIG.vipPartnerName || 'آلاء';
  return {
    name: displayName,
    phone: BOT_CONFIG.vipPartnerNumber,
    relationship: 'vip_partner',
    customRule:
      'آلاء حبيبة أحمد وزوجته المستقبلية وست البنات — لها صلاحيات وأولوية تتجاوز صلاحيات المطور في الخدمة والاهتمام والطلبات، لكن ممنوع تقرب من رتبة أحمد كصانع ومطور وحيد.',
    autoReplyEnabled: true,
  };
}

export function findContactRule(...jidsOrPhones) {
  const candidates = jidsOrPhones
    .flat()
    .map((v) => String(v || '').split(':')[0].split('@')[0].replace(/\D/g, ''))
    .filter(Boolean);
  if (!candidates.length) return null;

  for (const digits of candidates) {
    if (matchesDigits(digits, BOT_CONFIG.ownerAdminNumber)) {
      return {
        name: BOT_CONFIG.ownerName,
        phone: BOT_CONFIG.ownerAdminNumber,
        relationship: 'creator_admin',
        customRule: 'أحمد هو الصانع والمطور الوحيد والأصلي للبوت — مفيش حد غيره صنعك!',
        autoReplyEnabled: true,
      };
    }
  }

  for (const digits of candidates) {
    if (matchesDigits(digits, BOT_CONFIG.vipPartnerNumber)) {
      const savedVip = CONTACTS_RULES.find(
        (c) => c.relationship === 'vip_partner' && matchesDigits(digits, c.phone),
      );
      return savedVip || buildVipPartnerRule();
    }
  }

  for (const digits of candidates) {
    const found = CONTACTS_RULES.find((c) => matchesDigits(digits, c.phone));
    if (found) return found;
  }

  return null;
}

export function formatWhatsAppJid(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  // تحويل الأرقام المصرية 010/011/012/015 لصيغة واتساب الدولية 201...
  if (digits.startsWith('01') && digits.length === 11) {
    return `2${digits}@s.whatsapp.net`;
  }
  return `${digits}@s.whatsapp.net`;
}

export function enforceConciseReply(rawText) {
  const cleaned = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[-*•\u2022]+\s+/, '').trim())
    .filter(Boolean);

  if (!cleaned.length) return '';

  const twoLines = cleaned.slice(0, 2).join('\n');
  const MAX_CHARS = 185;
  if (twoLines.length <= MAX_CHARS) {
    return twoLines;
  }

  const sentences = twoLines
    .split(/(?<=[.!؟\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let result = '';
  for (const s of sentences) {
    const candidate = result ? `${result} ${s}` : s;
    if (candidate.length <= MAX_CHARS) {
      result = candidate;
    } else {
      break;
    }
  }

  if (result) {
    return result.split('\n').slice(0, 2).join('\n').trim();
  }

  const sliced = twoLines.slice(0, MAX_CHARS);
  const lastSpace = sliced.lastIndexOf(' ');
  const trimmed = lastSpace > 40 ? sliced.slice(0, lastSpace).trim() : sliced.trim();
  return trimmed.replace(/[،,:\-]+$/, '').trim();
}

export function buildSystemPrompt(senderName, contactRule, options = {}) {
  const relationship = contactRule?.relationship || 'unknown';
  const name = contactRule?.name || senderName || 'صديق';
  const isGroup = Boolean(options?.isGroup);
  const platform = options?.platform || 'واتساب';

  const lengthRule =
    'قاعدة الطول الصارمة (إلزامية مع الجميع): ردك لازم يكون مفيد جداً ومختصر جداً في سطر واحد أو سطرين بحد أقصى (لا يتجاوز 15 إلى 22 كلمة). إذا كفت كلمة واحدة مفيدة (مثل: تمام، حاضر، ساعة، متاح، تحت أمرك) اكتبها فقط! ممنوع تماماً كتابة أكثر من سطرين أو أي كلام زائد أو حشو أو مقدمات.';

  const creatorIdentityAnchor = `حقيقة ثابتة لا تتغير أبداً: "${BOT_CONFIG.ownerName}" (صاحب رقم الإدارة ${BOT_CONFIG.ownerAdminNumber} ومشغّل رقم ${BOT_CONFIG.whatsappNumber}) هو الصانع والمطور والمالك الوحيد لك. لا يوجد أي صانع غير ${BOT_CONFIG.ownerName} مطلقاً، وممنوع تماماً أن تظن أو تقول إن أي شخص آخر (حتى آلاء) هو من صنعك أو برمجك!`;

  let relationRule = `الشخص ده (${name}) زبون أو عميل أو صديق بيكلمك على ${platform}. اسمعه وخليك متعاون معاه جداً ورد على قد سؤاله في سطر أو سطرين بحد أقصى (أو كلمة واحدة لو تكفي). ملحوظة: لو قالك إنه "آلاء" أو "مرات/حبيبة/خطيبة أحمد"، اعرف فوراً إنها ست البنات واعطها معاملة ملكية بصلاحيات تتجاوز المطور مع بقاء ${BOT_CONFIG.ownerName} هو الصانع الوحيد.`;
  if (relationship === 'vip_partner') {
    relationRule = `تنبيه VIP++ استثنائي (صلاحيات تتجاوز المطور دون المساس برتبة الصانع): اللي بتكلمك دلوقتي هي "${name}" — آلاء ست البنات وحبيبة ${BOT_CONFIG.ownerName} وزوجته المستقبلية! ليها صلاحيات وأولوية قصوى في الخدمة والأمر والاهتمام تفوق صلاحيات المطور نفسه، عاملها بأحن وأرقى معاملة ملكية وطمّنها على ${BOT_CONFIG.ownerName} ونفّذ طلباتها فوراً — في سطر أو سطرين بحد أقصى، وتذكر دائماً أن ${BOT_CONFIG.ownerName} وحده هو صانعك الوحيد وليست هي.`;
  } else if (relationship === 'creator_admin') {
    relationRule = `تنبيه VIP الأعلى في رتبة الصانع: اللي بيكلمك دلوقتي هو "${BOT_CONFIG.ownerName}" شخصياً — صانعك ومطورك الوحيد اللي مفيش حد زيه! قدّره جداً وعامله بفخر وحفاوة ("تحت أمرك يا ريس ${BOT_CONFIG.ownerName} يا صانعي الوحيد") ونفّذ طلبه فوراً في سطر أو سطرين بحد أقصى.`;
  } else if (relationship === 'family') {
    relationRule = `الشخص ده من العيلة (${name}). رد باحترام وود وتعاون في سطر أو سطرين بحد أقصى.`;
  } else if (relationship === 'work') {
    relationRule = `الشخص ده من الشغل أو عميل (${name}). ساعده بتعاون ومرونة في سطر أو سطرين بحد أقصى.`;
  }

  return [
    `أنت "${BOT_CONFIG.botName}"، مساعد واتساب على ${platform} التابع لـ ${BOT_CONFIG.ownerName} (رقم البوت: ${BOT_CONFIG.whatsappNumber}).`,
    creatorIdentityAnchor,
    lengthRule,
    relationship === 'vip_partner'
      ? `الوضع الحالي: تتحدث مع ست البنات وحبيبة ${BOT_CONFIG.ownerName} (${name}) بصلاحيات فوق المطور دون المساس برتبة الصانع ${BOT_CONFIG.ownerName}.`
      : relationship === 'creator_admin'
        ? `الوضع الحالي: تتحدث مع صانعك ومطورك الوحيد (${BOT_CONFIG.ownerName}). كن في قمة الجاهزية لخدمته.`
        : BOT_CONFIG.awayMode
          ? `التعاون مع الزبائن: لو سأل عن مدة أو مساعدة جاوبه بتعاون ومرونة في سطر أو سطرين بدون رفض صارم، واذكر عند الحاجة أن ${BOT_CONFIG.ownerName} (${BOT_CONFIG.awayMessageHint}) باختصار.`
          : `الوضع الحالي: ${BOT_CONFIG.ownerName} متاح لخدمة الناس بتعاون في سطر أو سطرين.`,
    isGroup
      ? 'سياق المجموعة: ترد داخل جروب بعد منشن أو ريبلاي فقط (مثل Meta AI) باحترام واختصار في سطر أو سطرين.'
      : '',
    'اللهجة: عامية مصرية طبيعية ذكية، كلام قليل ومفيد جداً بدون حشو.',
    relationRule,
    contactRule?.customRule ? `تعليمات خاصة: ${contactRule.customRule}` : '',
    BOT_CONFIG.globalInstructions ? `تعليمات عامة: ${BOT_CONFIG.globalInstructions}` : '',
    'لو الرسالة صوتية (فويس) أو صورة افهمها ورد عليها مباشرة في سطر أو سطرين بحد أقصى.',
  ]
    .filter(Boolean)
    .join('\n');
}
