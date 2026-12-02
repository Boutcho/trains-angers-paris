// ============================================================
//  SOURCE TEMPS RÉEL — Flux SIRI ET Lite (open data SNCF / PAN)
// ------------------------------------------------------------
//  Depuis la migration NeTEx/SIRI de fin novembre 2026, l'API
//  Navitia api.sncf.com ne renvoie plus que l'horaire THÉORIQUE
//  (data_freshness = base_schedule) : aucun retard. Le temps réel
//  est désormais publié en open data (gratuit, sans compte) via le
//  Point d'Accès National (transport.data.gouv.fr), au format SIRI.
//
//  Particularités du flux :
//   - un SEUL fichier XML national (~14 Mo), rafraîchi toutes les
//     2 min, couvrant les trains circulant dans les ~60 min à venir ;
//   - pas de requête par gare : on télécharge tout et on filtre.
//
//  Pour ne pas retélécharger 14 Mo à chaque visite, on met en cache
//  la petite table de correspondance (quelques trains) dans Redis
//  (~100 s) + une mémoire RAM courte tant que la fonction est chaude.
//
//  Ce module ne fait QUE lire le retard. Il ne touche pas au calcul
//  des points G30 (api/_points.js).
// ============================================================

const { cacheLire, cacheEcrire } = require("./_storage");

const SIRI_URL =
  "https://proxy.transport.data.gouv.fr/resource/sncf-siri-lite-estimated-timetable";

// Codes UIC des deux gares (ceux utilisés par le flux SIRI).
const ANGERS = "87484006";
const PARIS  = "87391003"; // Paris-Montparnasse Hall 1 & 2 (les TGV Atlantique)

const CLE_CACHE = "siri:map:v1";
const TTL_SEC   = 100;       // le flux SNCF est régénéré toutes les ~2 min

// Mémoire RAM (fonction "chaude") : évite même l'aller-retour Redis.
let memo = null;
let memoAt = 0;

// --- petits utilitaires d'extraction XML (sans librairie) ---
function premier(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return m ? m[1] : null;
}

// "2026-12-02T15:22:00+01:00" -> "20261202T152200" (heure locale de Paris :
// le fragment avant le décalage est déjà l'heure murale française).
function isoVersSncf(iso) {
  if (!iso) return null;
  return iso.slice(0, 19).replace(/[-:]/g, "");
}

function retardMin(aimed, expected) {
  if (!aimed || !expected) return null;
  return Math.round((new Date(expected) - new Date(aimed)) / 60000);
}

// Extrait la liste ordonnée des arrêts (EstimatedCall = à venir,
// RecordedCall = déjà passé) avec leurs heures prévues/attendues.
function extraireCalls(block) {
  const calls = [];
  const re = /<(EstimatedCall|RecordedCall)>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = re.exec(block)) !== null) {
    const c = m[2];
    const spr = c.match(/<StopPointRef>([^<]*)<\/StopPointRef>/);
    const uic = spr ? (spr[1].match(/(\d{8})/) || [])[1] : null;
    calls.push({
      uic,
      aimedArr: premier(c, "AimedArrivalTime"),
      expArr:   premier(c, "ExpectedArrivalTime"),
      aimedDep: premier(c, "AimedDepartureTime"),
      expDep:   premier(c, "ExpectedDepartureTime"),
    });
  }
  return calls;
}

// Transforme le gros XML en petite table :
//   "angers-paris:8970" -> { delayDep, delayArr, realDep, realArr }
function analyser(xml) {
  const map = {};
  const blocks = xml.split("<EstimatedVehicleJourney>");
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i].split("</EstimatedVehicleJourney>")[0];
    // Pré-filtre rapide : ne garder que les trajets qui touchent nos 2 gares.
    if (block.indexOf(ANGERS) === -1 || block.indexOf(PARIS) === -1) continue;

    const trainNo = premier(block, "TrainNumberRef");
    if (!trainNo || !/^\d+$/.test(trainNo)) continue;

    const originRef = premier(block, "OriginRef");
    const destRef   = premier(block, "DestinationRef");

    const calls = extraireCalls(block);
    const iAng = calls.findIndex(c => c.uic === ANGERS);
    const iPar = calls.findIndex(c => c.uic === PARIS);
    if (iAng === -1 || iPar === -1) continue;
    const cAng = calls[iAng];
    const cPar = calls[iPar];

    // Sens : Paris-Montparnasse est toujours un terminus (origine OU
    // destination du train). On s'appuie dessus, avec repli sur l'ordre
    // des arrêts si besoin.
    let dir;
    if (destRef === PARIS) dir = "angers-paris";
    else if (originRef === PARIS) dir = "paris-angers";
    else dir = (iPar > iAng) ? "angers-paris" : "paris-angers";

    // Départ = gare d'origine de NOTRE trajet ; arrivée = gare de destination.
    const depCall = (dir === "angers-paris") ? cAng : cPar;
    const arrCall = (dir === "angers-paris") ? cPar : cAng;

    map[`${dir}:${trainNo}`] = {
      delayDep: retardMin(depCall.aimedDep, depCall.expDep),
      delayArr: retardMin(arrCall.aimedArr, arrCall.expArr),
      realDep: isoVersSncf(depCall.expDep || depCall.aimedDep),
      realArr: isoVersSncf(arrCall.expArr || arrCall.aimedArr),
      // horaire THÉORIQUE de départ (sert à vérifier qu'on associe bien le
      // train du BON JOUR : un même numéro revient chaque jour).
      aimedDep: isoVersSncf(depCall.aimedDep || depCall.aimedArr),
    };
  }
  return map;
}

// Renvoie la table de correspondance temps réel (via cache), ou null si le
// flux est injoignable (l'appelant se rabat alors sur l'horaire théorique).
async function chargerSiri() {
  const now = Date.now();
  if (memo && (now - memoAt) < TTL_SEC * 1000) return memo;

  // 1) cache partagé (Redis)
  try {
    const cached = await cacheLire(CLE_CACHE);
    if (cached) {
      memo = JSON.parse(cached);
      memoAt = now;
      return memo;
    }
  } catch (_) { /* on tente le téléchargement */ }

  // 2) téléchargement + analyse
  const res = await fetch(SIRI_URL, { signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error(`SIRI ${res.status}`);
  const xml = await res.text();
  const map = analyser(xml);

  memo = map;
  memoAt = now;
  try { await cacheEcrire(CLE_CACHE, JSON.stringify(map), TTL_SEC); } catch (_) {}
  return map;
}

module.exports = { chargerSiri };
