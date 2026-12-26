// Pure data and word helpers for `repeats` (design §18.4): a small bilingual (Czech, English) lexicon of how people
// instruct a coding agent. Words are folded first: lower case, no diacritics. Add words here, not in the algorithm.

/** Folds case and diacritics: `Nepiš` -> `nepis`. */
export const foldWord = (s: string): string => s.toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");

interface Concept {
  /** `@write`, ... */
  id: string;
  /** Whole folded word. Czech forms are imperatives and infinitives, not past tense ("he wrote" is no instruction). */
  re: RegExp;
  /** Common forms that a misspelled word is compared with. */
  forms: string[];
}

const c = (id: string, re: RegExp, forms: string): Concept => ({ id, re, forms: forms.split(" ").filter((f) => f !== "") });

/** Verbs of an instruction, and the nouns that stand for them ("no comments"). */
const ACTIONS: Concept[] = [
  c("@write", /^(?:(?:na|za|do|se|vy|pri|pre)?pis(?:te|es|ete|uj|ujte|ovat|ovani)?|(?:na|za|do|se)?psat|(?:o|za)?kom+ent(?:uj|ujte|ovat|ovani|ar|are|aru|arem|arich|y|u|em)?|com+ent(?:s|ing|ed|uj|ujte|ovat|ovani|ni|y|u|em|ar|are|aru)?|writ(?:e|es|ing|ten)|post(?:ni|nout|uj|ing|s)?|publi(?:kuj|kovat|sh|shing))$/, "pis napis zapis zapisuj komentuj commentuj comentuj komentar comment comments write writing postuj publikuj publish"),
  c("@put", /^(?:(?:pri|za|vy)?(?:dej|davej|dat|davat)(?:te)?|vloz(?:te|it)?|vkladej(?:te)?|doplnuj|dopln|add(?:s|ing)?|put(?:s|ting)?|insert(?:s|ing)?)$/, "davej pridej pridavej vkladej insert"),
  c("@send", /^(?:(?:ode?|za|pre|pri)?(?:sli|posli|posilej|silej|silat|poslat|posilat|eslat)(?:te)?|send(?:s|ing)?)$/, "posli posilej odesli send sending"),
  c("@edit", /^(?:(?:u)?prav(?:uj|ujte|te|it|ovat)?|(?:z|vy|po)?men(?:te|it|uj)?|edit(?:uj|ovat|s|ing)?|chang(?:e|es|ing)|modif(?:y|ies|ying)|updat(?:e|es|ing|ni|uj)|aktualizuj|aktualizovat|rewrite|prepracuj|refactor(?:uj|ing)?|refaktoruj)$/, "uprav upravuj zmen edituj change modify update aktualizuj refactor"),
  c("@create", /^(?:vytvor(?:te|it)?|vytvarej(?:te)?|zaloz(?:it)?|zakladej|creat(?:e|es|ing)|generat(?:e|es|ing)|(?:vy)?generuj(?:te)?)$/, "vytvor vytvarej zaloz create generate generuj"),
  c("@invent", /^(?:vymysl(?:ej|ejte|et|i)?|domysl(?:ej|ejte|et|i)|(?:od)?hadej(?:te)?|odhaduj|predpokladej|invent(?:s|ing)?|guess(?:es|ing)?|assum(?:e|es|ing)|hallucinate)$/, "vymyslej domyslej hadej odhaduj predpokladej invent guess assume"),
  c("@delete", /^(?:(?:s|vy|pro)?maz(?:te|at|ej)?|odstran(?:te|it|uj)?|delet(?:e|es|ing)|remov(?:e|es|ing)|drop(?:s|ping)?)$/, "smaz vymaz odstran delete remove"),
  c("@commit", /^(?:za|z)?[ck]om+it(?:s|ni|nete|nout|uj|ujte|ovat|ovani|ed|ting|ted|y|u|em|ovala?)?$/, "commit commitni commituj komituj commitovat"),
  c("@push", /^push(?:ni|nete|nout|uj|ujte|ovat|es|ing|ed|u|em)?$/, "pushni pushuj pushovat"),
  c("@merge", /^(?:za|z|pro)?merg(?:e|es|ing|ed|ni|nout|uj|ujte|ovat|nete)$/, "merge merguj zamerguj mergni"),
  c("@deploy", /^(?:nasad(?:te|it)?|nasazuj(?:te)?|nasazovat|deploy(?:s|ing|ni|uj|ment)?|releas(?:e|ing|ni))$/, "nasad nasazuj deploy release"),
  c("@run", /^(?:(?:s)?(?:pust|poustej)(?:te)?|(?:s)?(?:pustit|poustet)|run(?:s|ning)?|execut(?:e|es|ing)|launch)$/, "spust spoustej poustej execute"),
  c("@test", /^(?:o|pre)?test(?:y|u|uj|ujte|ovat|ovani|s|ing|ed|ni|em|ech)?$/, "otestuj testuj testy tests testing"),
  c("@check", /^(?:(?:z|pre)?kontroluj(?:te)?|kontrol(?:a|u|y|ovat)|(?:pro|z)?over(?:te|it|uj)?|proveruj|check(?:s|ing|ni|uj)?|verif(?:y|ies|ying)|validat(?:e|ing))$/, "zkontroluj kontroluj over proveruj check verify validate"),
  c("@review", /^(?:(?:z|pro)?review(?:uj|ujte|ovat|ni|s|ing|ed|u)?|(?:z)?revid(?:uj|ovat)|reviz[ei])$/, "review zreviewuj reviewuj"),
  c("@look", /^(?:pre?cti|(?:na|pre)?cist|projdi|prochazej|(?:po)?divej|(?:po)?dival|koukni|koukej|mrkni|read(?:s|ing)?|look(?:s|ing)?)(?:te)?$/, "precti projdi podivej koukni mrkni"),
  c("@ask", /^(?:(?:ze|do)?(?:ptej|ptat|ptavej)(?:te)?|ask(?:s|ing)?)$/, "zeptej ptej"),
  c("@use", /^(?:pouzij|pouzivej|pouzit|pouzivat)(?:te)?$|^us(?:e|es|ing)$/, "pouzij pouzivej"),
  c("@touch", /^(?:(?:sahej|(?:do)?tykej)(?:te)?|sahat|touch(?:es|ing)?)$/, "sahej dotykej touch"),
  c("@translate", /^(?:(?:pre)loz(?:te|it)?|prekladej(?:te)?|translat(?:e|es|ing|ion))$/, "preloz prekladej translate"),
  c("@explain", /^(?:vysvetl(?:i|ete|uj|it)|(?:po)pis|explain(?:s|ing)?|describ(?:e|ing))$/, "vysvetli vysvetluj explain describe"),
  c("@summarize", /^(?:shrn(?:i|ete|out|uti)?|sumarizuj|summari[sz](?:e|es|ing)|summary)$/, "shrn shrnuti summarize summary"),
  c("@answer", /^(?:odpov(?:ez|idej|edz|idat|edet)(?:te)?|answer(?:s|ing)?|repl(?:y|ies|ying)|respond(?:s|ing)?)$/, "odpovez odpovidej answer reply respond"),
  c("@fix", /^(?:oprav(?:te|it|uj)?|vyres(?:te|it)?|fix(?:es|ing|ni|uj|nout)?|resolv(?:e|es|ing)|solv(?:e|ing))$/, "oprav opravuj vyres resolve"),
  c("@prepare", /^(?:(?:pri)prav(?:te|it|uj)?|navrhni(?:te)?|navrhnout|prepar(?:e|es|ing)|draft(?:s|ing)?|propos(?:e|es|ing))$/, "priprav pripravuj navrhni prepare draft propose"),
  c("@wait", /^(?:(?:po)?ckej(?:te)?|wait(?:s|ing)?)$/, "pockej"),
];

/** How something should be done. */
const STYLES: Concept[] = [
  c("@brief", /^(?:strucn(?:e|y|ou|eji|ejsi|a)|kratc?(?:e|ky|ke|kou|si|kej)|kratk(?:y|e|a|ou)|zkrat(?:it|te|ka)?|zkracen(?:e|y)|vecn(?:e|y)|concise(?:ly)?|brief(?:ly)?|short(?:er|ly)?|terse(?:ly)?)$/, "strucne kratce zkrat concise brief shorter"),
  c("@long", /^(?:(?:saho)?dlouh(?:e|y|a|ou|ych)|zdlouhav(?:e|y)|lengthy|verbose(?:ly)?|long)$/, "dlouhe sahodlouhe lengthy verbose"),
  c("@simple", /^(?:jednoduch(?:e|y|ou|a|eji)|jednoduse(?:ji)?|simpl(?:e|y|er))$/, "jednoduse jednoduche simple"),
  c("@czech", /^(?:cesk(?:y|e|em|ou|a)|cestin(?:a|e|u|y|ou)|czech|cj|cz)$/, "cesky cestine czech"),
  c("@english", /^(?:anglick(?:y|e|em|ou|a)|anglictin(?:a|e|u|y|ou)|english)$/, "anglicky anglictine english"),
  c("@human", /^(?:lidsk(?:y|e|ou|a)|lidstej(?:i|si)|human(?:ly|ized)?)$/, "lidsky"),
];

/** Topics with many names. They group clauses but never make one an instruction. */
const TOPICS: Concept[] = [
  c("@here", /^(?:tady|zde|sem|here|chat(?:u|e|em)?|vlakn(?:o|a|e|u)|thread)$/, "tady vlakna"),
  c("@local", /^(?:lokaln(?:e|i|y)|local(?:ly)?)$/, "lokalne lokalni locally"),
];

/** Services an agent can write to through a tool. */
const SERVICES: Concept[] = [
  c("@jira", /^jir(?:a|y|e|u|o|ou)$/, "jira jiry jire jiru"),
  c("@confluence", /^(?:confluenc(?:e|i|y)|konfluenc(?:e|i))$/, "confluence confluenci"),
  c("@slack", /^slack(?:u|em)?$/, "slack slacku"),
  c("@github", /^github(?:u|em)?$/, "github githubu"),
  c("@gitlab", /^gitlab(?:u|em)?$/, "gitlab gitlabu"),
  c("@notion", /^notion(?:u|em)?$/, "notion"),
  c("@trello", /^trell(?:o|a|u)$/, "trello"),
  c("@mail", /^(?:e?mail(?:u|em|y|s|ing)?|gmail(?:u|em)?|outlook(?:u|em)?)$/, "email gmail outlook"),
];

export type Kind = "action" | "style" | "service" | "topic";
const GROUPS: Array<[Kind, Concept[]]> = [["action", ACTIONS], ["style", STYLES], ["service", SERVICES], ["topic", TOPICS]];
const KIND = new Map<string, Kind>(GROUPS.flatMap(([k, list]) => list.map((x): [string, Kind] => [x.id, k])));
const CONCEPTS = GROUPS.flatMap(([, list]) => list);
/** Known form -> concept, for misspelled words. */
const FORMS = new Map<string, string>(CONCEPTS.flatMap((x) => x.forms.map((f): [string, string] => [f, x.id])));

export const kindOf = (item: string): Kind | undefined => KIND.get(item);

const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter((w) => w !== ""));

/** Words that are one typing error away from a lexicon form but are something else. */
const NOT_TYPOS = words(`
  white quite done dost font donut wont cont don dot what that chat past most host cost lost list last port sort send
  men mene jeste test text next best rest pest vest nest west checks tedy tedy cada kam tam sam nam vam kde
  necht nechte nechej nechavej nevis nevim nevi nejis nejsi nejsou nemas nemam nema nebo nebyl nebude nebylo nejde nemuze nemuzes nemusis neres
  posl popis poli pole posta kopis zapisy napise price prize sent spend sand bend push puls bush commit comet
  fixed mixed merge verge large under order other there where these those three tests chance charge orange
  addon address added adding cheek chuck create crate read ready road real head remove remote delete
  pravy prava pravo zmena zmeny jiny jine jina jiri jirka tyto teto toto short shore start state store story
`);

/** Words that carry no topic. */
export const STOP = words(`
  a aby abych abys abyste ahoj aj ak aktualne ale ani ano asi at az bez bud bude budes budeme budou by byl byla bylo byly bych bychom bys byt
  celkem ci co cokoliv coz da dal dale dalsi diky do dobre dost dokud dopredu fakt hele hlavne ho hodne i ihned ja jak jake jako jaky jakoby je jeho jej jejich
  jen jenom jeste jestli jestlize jde ji jich jim jinak jine jiny jo jsem jsi jsme jsou jste k kde kdo kdy kdyz ke ktera ktere ktery kvuli m ma mam mame mas mate me
  mel mela mezi mi mit mne moc mohl mozna moje muj muze muzes muzeme musi musis my na nad nam nami napr napriklad nas nase ne neco nebo nejak nejaky nejake
  neni nez nic nich nim nicmene no normalne o od ok on ona oni ono opravdu pak po pod podle pokud porad potom pouze prave pred pres pri pro proc prosim prosimte proste proto protoze prvni
  presne rovnou s sam se si sice spis sve svuj ta tak taky take takze tam tato te ted tech tedy tem ten tento ti to tobe toho tohle tom tomu toto treba tu tuto tvuj ty tyto u uz
  v vam vas vase ve vedle vic vice vlastne vse vsak vsechno vsechny vsechna vuci vubec vy z za zas zase zatim zda ze zcela
  about above after again all also am an and any anything anyway are as at be because been before being but by can could did does doing else etc
  even every everything few first for from further get gets give go going gonna good got had has have having he hello her hey hi him his how i if im in into is it its itself
  just kind know let lets like lot make makes making me more most much must my need needs next now of off oh on once one only onto or other our out over own per please pls
  really same she should so some something still such sure than thank thanks that the their them then there these they thing things this those through till too
  until up us very via want wants was way we well were what when where whether which while who why will with within would yes yet you your yours
  udelej udelat udelejte delej delat dela dodelej do make pokracuj continue muzes chci chtel potrebuju potrebuji potrebujeme rekni
`);

/** Marks a standing instruction rather than a one-off request. */
export const ALWAYS = words("vzdy vzdycky pokazde nadale priste odted always everytime whenever");

/** Particles that negate the verb after them. */
export const NEGATORS = words("dont donot never nikdy nechci nechceme nesmis nesmite nemas");
/** English verbs that prohibit the "-ing" form after them. */
export const NEGATE_ING = words("stop avoid");
/** Particles that negate a noun: "bez komentaru", "no comments". */
export const NOUN_NEGATORS = words("bez no without zadny zadne zadna zadnou");
/** "dont", also with one extra letter or two swapped ones. */
export const isDont = (w: string): boolean => !NOT_TYPOS.has(w) && isNear(w, "dont");
/** Subjects that make "I don't see it" a statement. */
export const SUBJECTS = words("i we they he she it that which users people");

/** True when `a` becomes `b` with one insertion, deletion, replacement or swap; short words only insert or swap. */
export function isNear(a: string, b: string): boolean {
  if (a === b) return true;
  if (b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (x: string, n: number) => x.slice(i + n);
  if (a.length === b.length && a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, 2) === rest(b, 2)) return true;
  if (a.length === b.length + 1) return rest(a, 1) === rest(b, 0);
  if (b.length < 5) return false;
  if (a.length === b.length) return rest(a, 1) === rest(b, 1);
  return rest(a, 0) === rest(b, 1);
}

const cache = new Map<string, string | undefined>();

/** Concept of a folded word, tolerating one typing error; undefined when it is none. */
export function conceptOf(word: string): string | undefined {
  if (cache.has(word)) return cache.get(word);
  let id = CONCEPTS.find((x) => x.re.test(word))?.id;
  if (id === undefined && word.length >= 4 && !NOT_TYPOS.has(word) && !STOP.has(word)) {
    id = FORMS.get([...FORMS.keys()].find((f) => isNear(word, f)) ?? "");
  }
  if (cache.size > 50_000) cache.clear();
  cache.set(word, id);
  return id;
}

/** Action of a Czech negated verb (`nepis`, `necommituj`, misspelled `nepios`), or undefined. */
export function negatedAction(word: string): string | undefined {
  if (!word.startsWith("ne") || word.length < 5 || NOT_TYPOS.has(word) || STOP.has(word)) return undefined;
  const verb = word.slice(2);
  const exact = ACTIONS.find((x) => x.re.test(verb))?.id;
  if (exact !== undefined) return exact;
  const near = [...FORMS].find(([f, id]) => kindOf(id) === "action" && isNear(word, `ne${f}`));
  if (near) return near[1];
  // An unknown verb in the imperative still is a prohibition.
  return /(?:uj|ej)(?:te)?$/.test(verb) && verb.length >= 5 ? stem(verb) : undefined;
}

const ENDINGS = "ovani ovat ujte ejte ami emi imi ymi ach ech ich ych ing uje uji uju eho emu ed es uj ej it at et ou em um am im ym a e i o u y s".split(" ");

/** Light stem: cuts one common Czech or English ending, never below three letters. */
export function stem(word: string): string {
  for (const e of ENDINGS) if (word.endsWith(e) && word.length - e.length >= (e.length === 1 ? 3 : 4)) return word.slice(0, -e.length);
  return word;
}
