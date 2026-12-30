// Pawsling server: a Cloudflare Worker over a D1 database.
// Game requests carry Telegram's initData. Its signature is checked with the bot token,
// so everything is tied to the Telegram account that is actually playing.
//
// POST /board    { initData, night?, stars?, board? }
//   saves the player's best Night Shift waves and total stars (only ever raised),
//   and when `board` is "night" or "stars" returns the top of that board and the player's rank.
// POST /invoice  { initData, item, lang }  ->  { link }
//   a Telegram Stars invoice for an in-game item, opened in the game with WebApp.openInvoice.
// POST /inventory { initData }  ->  { items }   what the player owns (boosters, hats, heroes)
// POST /use       { initData, item }  ->  { ok, items }   spends one booster
// POST /daily     { initData }  ->  today's login bonus (once a day), streak, invite count, bot name;
//   a first visit through a friend's link (start_param ref_<id>) gifts both players
//   (also the news channel for the player's language and whether its subscription gift was taken)
// POST /subscribed { initData, lang }  ->  { ok, reward, items, channel }  a heart, once, for being subscribed to the news channel
// POST /event     { initData, id, level }  ->  { ok }  a seasonal event level won; keeps the furthest level of this year's run
//   (the game keeps its own progress; this only lets the news channels count who has the event hat)
// POST /challenge { initData, reward }  ->  the daily challenge reward, once a day
// POST /notify    { initData, on, tz, room, lang }  ->  raid alerts on or off (on by default; tz: getTimezoneOffset minutes)
// POST /raid      { initData, id }  ->  { ok, late?, reward, items }  the raid bonus, if the raid was repelled in time
// cron (every hour): players with alerts on who haven't played for a while get, at most once a day and
//   between 10:00 and 21:00 their time, a raid alert with a picture and a button; they have 30 minutes
// POST /share     { initData, lang }  ->  { id }  an invite card (picture, text, Play button with the
//   player's referral link) prepared for WebApp.shareMessage; t.me Mini App links get no link preview
// cron (every hour): posts to the news channels (CHANNEL_UK, CHANNEL_EN) and the community group's Events topic
//   (COMMUNITY_GROUP), see "news channels" and "community group" below
// cron (Monday 00:05 UTC): the week's top 3 in Night Shift get prizes and a message from the bot
// POST /tg       the bot's webhook (set automatically on the first game request):
//   approves pre-checkout queries, records successful payments and refunds, answers /start,
//   and answers inline queries (@the_bot in any chat) with the player's invite card, in the language named
//   after the bot's name (@the_bot en) or the player's own.
// ADMIN_ID (secret, optional): the owner's Telegram id. The bot messages the owner about every
//   purchase and refund, and answers the owner's /sales with a sales summary. Other text sent to the
//   bot goes to the owner as a support message; the owner's reply to it goes back to that player.

const MAX_AGE = 7 * 24 * 3600; // initData older than this is refused
const LIMITS = { night: 500, stars: 600 }; // anything above is not a real result (stars: 3 per level, with room for new rooms)
const TOP = 20;
// Items sold for Telegram Stars (currency XTR). The price is checked again at pre-checkout.
// `grant` is what lands in the player's inventory once the payment succeeds.
const ITEMS = {
  continue: { stars: 10 },
  continue2: { stars: 20 }, // the second Second wind in the same run
  heart3: { stars: 15, grant: { heart: 3 } },
  meter3: { stars: 15, grant: { meter: 3 } },
  hat_party: { stars: 20, grant: { hat_party: 1 } },
  hat_crown: { stars: 40, grant: { hat_crown: 1 } },
  hat_bow: { stars: 20, grant: { hat_bow: 1 } },
  rainbow: { stars: 25, grant: { rainbow: 1 } },
  hero_spark: { stars: 150, grant: { hero_spark: 1 } },
  hero_rex: { stars: 150, grant: { hero_rex: 1 } },
  armor3: { stars: 20, grant: { armor: 3 } }, // Armour and Hourglass boosters
  hourglass3: { stars: 20, grant: { hourglass: 3 } },
  hero_possum: { stars: 350, grant: { hero_possum: 1 } }, // legendary heroes
  hero_panda: { stars: 350, grant: { hero_panda: 1 } },
};
const BOOSTERS = ['heart', 'meter', 'wind', 'armor', 'hourglass']; // the only items that get used up (wind: a free Second wind)
// login bonus by day of the streak (the 7th day restarts the cycle)
// the chest ripens every 6 hours; inside: a heart or a quick start, and now and then a free Second wind
// the robot album: each card's tiers (10 / 50 / 200 wins) pay out once
const ALBUM_TYPES = ['vac', 'spray', 'mop', 'brush', 'fan', 'rc', 'shield', 'split', 'magnet', 'mole', 'printer', 'bomb', 'mimic', 'turret', 'tesla', 'warp', 'cryo', 'jelly', 'battery', 'signal', 'mirror', 'junk', 'boss', 'rush', 'cheer', 'hockey', 'ice', 'snowball', 'nutcracker', 'popcorn'];
const ALBUM_GIFTS = [null, { meter: 1 }, { heart: 1 }, { wind: 1 }];
// weekly quests: three a week; each pays once, all three add a free Second wind
const QUEST_GIFTS = { knots: { meter: 1 }, robots: { heart: 1 }, bosses: { heart: 1 }, noko: { meter: 1 }, stars3: { heart: 1 }, night: { meter: 1 }, combos: { meter: 1 }, lasers: { meter: 1 } };
const QUESTS_ALL = { wind: 1 };
const CHAL_GIFT = { heart: 1 }; // the first win of the weekly challenge
const SUB_GIFT = { heart: 1 }; // once, for subscribing to the news channel
const CHEST_HOURS = 6;
const rollChest = () => { const r = Math.random(); return r < .1 ? { wind: 1 } : r < .55 ? { heart: 1 } : { meter: 1 }; };
const MISS_GIFT = { heart: 1, meter: 1 }; // for a player back after 3+ days away
const STREAK_GIFT_DAYS = 30; // every 30 days in a row: the party hat, or a free Second wind for those who have it
const DAILY = [{ meter: 1 }, { heart: 1 }, { meter: 1 }, { heart: 1 }, { meter: 2 }, { heart: 2 }, { wind: 1, heart: 1, meter: 1 }];
const RAID_GIFT = { heart: 1, meter: 1 }, HEIST_BONUS = 15, HEIST_PICK = 2, RAID_MIN = 30, ROOMS_N = 26;
const REF_GIFT = { heart: 1, meter: 1 }; // for both the inviter and the new player
// Thanksgiving harvest, 20-29 November (UTC): a pumpkin per robot, thanks between friends, wreaths for the top places.
// The owner can try it before it starts under a separate key, so the real board starts clean
const THANKS_BONUS = 20, REF_PUMPKINS = 100, REF_SHARE = .1, BRONZE_MIN = 200, HARVEST_CAP = 100000;
const harvestWindow = (ts = Date.now()) => { const y = new Date(ts).getUTCFullYear(); return [Date.UTC(y, 10, 20), Date.UTC(y, 10, 30)]; };
// Ranked events: [month, day] of the first day and of the day after the last (a lower month: next year). prizes: the
// hats for 1st, 2nd-6th and 7th-20th; top3: extra items for the first three
const SEASONS = [
  { id: 'thanksgiving', from: [10, 20], to: [10, 30], prizes: ['hat_wreath_gold', 'hat_wreath_silver', 'hat_wreath_bronze'] },
  { id: 'newyear', from: [11, 15], to: [0, 11], prizes: ['hat_star_gold', 'hat_snow_silver', 'hat_snow_bronze'],
    top3: [{ armor: 2, hourglass: 2 }, { armor: 1, hourglass: 1 }, { armor: 1, hourglass: 1 }], advent: true },
];
// the ranked event running at ts, or the next one: { s, a, b, key, on }
function seasonAt(ts = Date.now()) {
  const y = new Date(ts).getUTCFullYear();
  let best = null;
  for (const s of SEASONS) for (const yy of [y - 1, y, y + 1]) {
    const a = Date.UTC(yy, s.from[0], s.from[1]), b = Date.UTC(yy + (s.to[0] < s.from[0] ? 1 : 0), s.to[0], s.to[1]);
    if (ts >= b) continue;
    if (!best || a < best.a) best = { s, a, b, key: `${s.id}-${yy}`, on: ts >= a };
  }
  return best;
}
// the key points count under: the running event's, or for the owner up to 45 days before one, its preview key
// (so the owner's tries never reach the real board)
function harvestKey(env, user, ts = Date.now()) {
  const c = seasonAt(ts);
  if (!c) return null;
  if (c.on) return c.key;
  if (isAdmin(env, user) && c.a - ts < 45 * 86400000) return c.key + '-preview';
  return null;
}
// the advent calendar: one window a day while New Year runs; gifts are points on the board, the last window an elf hat
const ADVENT_GIFTS = [{ meter: 1 }, { gifts: 15 }, { heart: 1 }, { gifts: 15 }, { meter: 1 }, { gifts: 20 }, { wind: 1 }, { heart: 1 }, { gifts: 20 }, { meter: 1 },
  { heart: 1 }, { gifts: 25 }, { meter: 1 }, { wind: 1 }, { gifts: 25 }, { heart: 1 }, { meter: 1 }, { gifts: 30 }, { heart: 1 }, { hat_elf: 1, gifts: 50 }];
// which day of the event it is, counting from 1 (0 before it starts)
const adventDay = c => (c.on ? Math.floor((Date.now() - c.a) / DAY) + 1 : 0);
const REF_ROOM_GIFT = { wind: 1 }, REF_ROOM_LEVELS = 4, REF_ROOM_MIN_S = 240; // for the inviter, once the friend has won the first room
const WEEK_PRIZES = [{ heart: 3, meter: 3, armor: 2 }, { heart: 2, meter: 2, armor: 1 }, { heart: 1, meter: 1, armor: 1 }];
const DAY = 86400000;
const utcDay = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 10);
function weekStart(ts = Date.now()) { // Monday 00:00 UTC of the week containing ts
  const d = new Date(ts), back = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back);
}
const weekKey = (ts = Date.now()) => utcDay(weekStart(ts));
const TEXT = {
  uk: { rooms: ['Кухня', 'Вітальня', 'Спальня', 'Ванна', 'Балкон', 'Горище', 'Гараж', 'Підвал', 'Дах', 'Сад', 'Серверна', 'Під\'їзд', 'Склад', 'Фабрика', 'Лабораторія', 'Космостанція', 'Полярна станція', 'Підводна база', 'Електростанція', 'Метро', 'Парк атракціонів', 'Звалище', 'Стадіон', 'Ковзанка', 'Засніжений двір', 'Святкова вітальня'], raid: room => `🚨 Тривога! Збунтована техніка напала на кімнату «${room}»!\n\nВідбий нальот за 30 хвилин і отримай бонус: ❤️ +1 серце і ⚡ +1 швидкий старт.`, raidBtn: '🐾 Відбити нальот',
    invite: 'Коти та єноти проти збунтованої техніки! Зіграй зі мною в Pawsling 🐾',
    sent: 'Дякуємо! Повідомлення передано розробнику.',
    refJoined: n => `${n} тепер у грі за твоїм запрошенням! Вам обом: +1 серце і +1 швидкий старт. А коли друг пройде першу кімнату, тобі — безкоштовне друге дихання.`,
    refRoom: n => `🎉 У ${n} уже позаду перша кімната! Подарунок за запрошеного друга: безкоштовне друге дихання 🌬, воно вже в грі.`,
    thanksGot: n => `🎃 ${n} дякує тобі! Вам обом +20 гарбузів у рейтингу врожаю.`,
    heroGift: n => `🎁 Pawsling дарує тобі героя «${n}»! Відкрий гру: герой уже чекає у списку героїв, додай його до команди.`,
    harvestWin: (place, n, prize) => `🏆 День подяки завершено: ти на ${place} місці (${n} 🎃)! Твоя нагорода — «${prize}». Вона вже в магазині серед прикрас: одягай!`,
    wreaths: ['Золотий вінок урожаю', 'Срібний вінок', 'Бронзовий вінок'],
    heist: (n, room) => `🎅 Хапко поцупив ${n} 🎁 з твого мішка й утік у кімнату «${room}»! Наздожени його за 30 хвилин, і подарунки повернуться з бонусом.`, heistBtn: '🏃 Наздогнати Хапка',
    nyThanksGot: n => `🎁 ${n} вітає тебе зі святами! Вам обом +20 подарунків у рейтингу.`, nyWin: (place, n, prize, extra) => `🏆 Новорічна подія завершилась: ти на ${place} місці (${n} 🎁)! Твоя нагорода — «${prize}»${extra ? ' ' + extra : ''}. Вона в магазині серед прикрас: вдягни її команді.`, nyBoost: (a, h) => `і ще 🛡 ${a} «Броня» та ⏳ ${h} «Пісочний годинник»`, nyPrizes: ['Золота зірка', 'Срібна сніжинка', 'Бронзова сніжинка'],
    nyCardTitle: '🎄 Новорічне запрошення', nyCardDesc: 'Подарунки під ялинку, адвент-календар і Золота зірка', nyInvite: '🎄 У Pawsling свято! Збирай подарунки під ялинку, відкривай адвент-календар і змагайся за Золоту зірку. Приєднуйся до моєї команди!',
    weekWin: (place, w, p) => `Тиждень «Нічної зміни» завершено: ти на ${place} місці (${w} ${ukWaves(w)})! Приз: ❤️ +${p.heart} «Серце+», ⚡ +${p.meter} «Швидкий старт» і 🛡 +${p.armor} «Броня». Вони вже у тебе: вмикай їх перед будь-яким рівнем.`,
    items: { heart3: ['Серце+ ×3', '+1 серце кожному героєві на 3 рівні.'], meter3: ['Швидкий старт ×3', 'Пів шкали «Бешкету» на старті 3 рівнів.'], armor3: ['Броня ×3', 'Щит на 25% міцності квартири на 3 рівні.'], hourglass3: ['Пісочний годинник ×3', '+3 ходи до норми трьох зірок на 3 рівні.'], hat_party: ['Святковий ковпак', 'Капелюшок для всієї команди, назавжди.'], hat_crown: ['Корона', 'Корона для всієї команди, назавжди.'], hat_bow: ['Бантик', 'Бантик для всієї команди, назавжди.'], rainbow: ['Райдужна нитка', 'Нитки героїв переливаються веселкою, назавжди.'], hero_rex: ['Рекс', 'Новий герой: пес-рятувальник, що лікує друзів, яких зачепить.'], hero_possum: ['Опі', 'Легендарний герой: опосум, що вдає мертвого й замість нокауту встає з усіма серцями.'], hero_panda: ['Вогник', 'Легендарний герой: червона панда, чий удар пробиває броню, щити й дзеркала.'], hero_spark: ['Іскра', 'Нова героїня: її удар перескакує блискавкою на найближчого ворога.'] },
    title: 'Друге дихання', desc: 'Продовж рівень: повна міцність квартири й усі герої знову на ногах.',
    start: n => `Привіт, ${n}! Збунтована техніка захопила квартиру. Запускай котів і єнотів, як з рогатки!`, play: '🐾 Грати',
    cardTitle: 'Запросити в Pawsling', cardDesc: 'Картка з кнопкою «Грати» і твоїм запрошенням: обом по бонусу', textTitle: 'Запрошення текстом', textDesc: 'Те саме, але без картинки', recTitle: 'Кинути виклик', recDesc: 'Покажи свій рекорд і запроси побити його', rec: (st, w) => `🏆 Мій рекорд у Pawsling: ⭐ ${st}${w ? ` · 🌙 «Нічна зміна»: ${w}` : ''}. Спробуєш побити?`, share: '📨 Запросити друга', shareText: 'Обери чат, і я надішлю туди картку з запрошенням. Коли друг зайде за нею в гру, ви обидва отримаєте +1 серце і +1 швидкий старт.', startQ: 'Кого запросимо?',
    streakEnds: (n, h) => `🔥 Твоя серія ${n} дн. згорить через ${h} год! Зайди в Pawsling і забери бонус дня.`,
    passNight: (name, me, them) => `🌙 ${name} випереджає тебе в «Нічній зміні»: ${me} проти твоїх ${them}. Відіграєшся?`,
    passStars: (name, me, them) => `⭐ ${name} випереджає тебе за зірками: ${me} проти твоїх ${them}. Наздоженеш?`, friendsBtn: '🏆 Рейтинг друзів',
    chestReady: '🎁 Твоя скриня в Pawsling дозріла й чекає! Відкрий і забери подарунок.',
    missYou: '🐾 Ми скучили! Коти та єноти тримають для тебе подарунок: ❤️ +1 серце і ⚡ +1 швидкий старт. Вони вже в грі.' },
  en: { rooms: ['Kitchen', 'Living room', 'Bedroom', 'Bathroom', 'Balcony', 'Attic', 'Garage', 'Basement', 'Roof', 'Garden', 'Server room', 'Stairwell', 'Warehouse', 'Factory', 'Lab', 'Space station', 'Polar station', 'Underwater base', 'Power plant', 'Subway', 'Fun park', 'Junkyard', 'Stadium', 'Ice rink', 'Snowy yard', 'Festive hall'], raid: room => `🚨 Alert! Rebel robots are raiding your home: ${room}!\n\nRepel the raid within 30 minutes and get a bonus: ❤️ +1 heart and ⚡ +1 quick start.`, raidBtn: '🐾 Repel the raid',
    invite: 'Cats and raccoons vs rebel robots! Play Pawsling with me 🐾',
    sent: 'Thanks! Your message has been sent to the developer.',
    refJoined: n => `${n} joined the game with your invite! You both get +1 heart and +1 quick start. And once your friend clears the first room, you get a free Second wind.`,
    refRoom: n => `🎉 ${n} has cleared the first room! Your gift for bringing a friend: a free Second wind 🌬, already in the game.`,
    thanksGot: n => `🎃 ${n} says thanks! +20 pumpkins on the harvest board for you both.`,
    heroGift: n => `🎁 Pawsling gives you a hero: ${n}! Open the game, the hero is waiting on the Heroes screen. Add them to your team.`,
    harvestWin: (place, n, prize) => `🏆 Thanksgiving is over: you finished #${place} (${n} 🎃)! Your reward: the ${prize}. It is in the shop among your looks: put it on!`,
    wreaths: ['Golden harvest wreath', 'Silver wreath', 'Bronze wreath'],
    heist: (n, room) => `🎅 Grabby swiped ${n} 🎁 from your sack and ran off to the ${room}! Catch it within 30 minutes and the gifts come back with a bonus.`, heistBtn: '🏃 Catch Grabby',
    nyThanksGot: n => `🎁 ${n} sends you holiday greetings! +20 gifts on the board for you both.`, nyWin: (place, n, prize, extra) => `🏆 The New Year event is over: you finished #${place} (${n} 🎁)! Your reward: the ${prize}${extra ? ' ' + extra : ''}. It is in the shop among your looks: put it on your team.`, nyBoost: (a, h) => `plus 🛡 ${a} Armour and ⏳ ${h} Hourglass`, nyPrizes: ['Golden star', 'Silver snowflake', 'Bronze snowflake'],
    nyCardTitle: '🎄 New Year invite', nyCardDesc: 'Gifts under the tree, an advent calendar and the Golden star', nyInvite: '🎄 It\'s the holidays in Pawsling! Collect gifts under the tree, open the advent calendar and compete for the Golden star. Join my team!',
    weekWin: (place, w, p) => `The Night Shift week is over: you finished #${place} (${w} waves)! Your prize: ❤️ +${p.heart} Heart+, ⚡ +${p.meter} Quick start and 🛡 +${p.armor} Armour. They are already yours: switch them on before any level.`,
    items: { heart3: ['Heart+ ×3', '+1 heart for every hero, for 3 levels.'], meter3: ['Quick start ×3', 'Half a Mischief meter at the start of 3 levels.'], armor3: ['Armour ×3', 'A shield of 25% home strength for 3 levels.'], hourglass3: ['Hourglass ×3', '+3 turns to the 3-star par for 3 levels.'], hat_party: ['Party hat', 'A hat for the whole team, forever.'], hat_crown: ['Crown', 'A crown for the whole team, forever.'], hat_bow: ['Bow', 'A bow for the whole team, forever.'], rainbow: ['Rainbow yarn', 'Hero threads shimmer in rainbow colours, forever.'], hero_rex: ['Rex', 'A new hero: a rescue dog that heals every friend he touches.'], hero_possum: ['Opie', 'A legendary hero: an opossum that plays dead and gets up with all hearts instead of a knockout.'], hero_panda: ['Ember', 'A legendary hero: a red panda whose hits break through armour, shields and mirrors.'], hero_spark: ['Sparky', 'A new hero: her hits arc like lightning to the nearest enemy.'] },
    title: 'Second wind', desc: 'Continue the level: full home strength and every hero back on their feet.',
    start: n => `Hi, ${n}! Rebel robots have taken over the flat. Launch the cats and raccoons like a slingshot!`, play: '🐾 Play',
    cardTitle: 'Invite to Pawsling', cardDesc: 'A card with a Play button and your invite: a bonus for you both', textTitle: 'Invite as text', textDesc: 'The same, without the picture', recTitle: 'Challenge a friend', recDesc: 'Show your record and dare them to beat it', rec: (st, w) => `🏆 My Pawsling record: ⭐ ${st}${w ? ` · 🌙 Night Shift: ${w}` : ''}. Can you beat it?`, share: '📨 Invite a friend', shareText: 'Pick a chat and I will send an invite card there. When your friend joins through it, you both get +1 heart and +1 quick start.', startQ: 'Who shall we invite?',
    streakEnds: (n, h) => `🔥 Your ${n}-day streak ends in ${h}h! Open Pawsling and grab today's bonus.`,
    passNight: (name, me, them) => `🌙 ${name} is ahead of you in Night Shift: ${me} against your ${them}. Going to win it back?`,
    passStars: (name, me, them) => `⭐ ${name} is ahead of you in stars: ${me} against your ${them}. Can you catch up?`, friendsBtn: '🏆 Friends board',
    chestReady: '🎁 Your Pawsling chest is ripe and waiting! Open it and grab the gift.',
    missYou: '🐾 We miss you! The cats and raccoons saved you a gift: ❤️ +1 heart and ⚡ +1 quick start. It is already in the game.' },
  pl: { rooms: ['Kuchnia', 'Salon', 'Sypialnia', 'Łazienka', 'Balkon', 'Strych', 'Garaż', 'Piwnica', 'Dach', 'Ogród', 'Serwerownia', 'Klatka schodowa', 'Magazyn', 'Fabryka', 'Laboratorium', 'Stacja kosmiczna', 'Stacja polarna', 'Baza podwodna', 'Elektrownia', 'Metro', 'Wesołe miasteczko', 'Złomowisko', 'Stadion', 'Lodowisko', 'Zaśnieżone podwórko', 'Świąteczny salon'], raid: room => `🚨 Alarm! Zbuntowane roboty napadły na pokój: ${room}!\n\nOdeprzyj nalot w 30 minut i zdobądź bonus: ❤️ +1 serce i ⚡ +1 szybki start.`, raidBtn: '🐾 Odeprzyj nalot',
    invite: 'Koty i szopy kontra zbuntowane roboty! Zagraj ze mną w Pawsling 🐾',
    sent: 'Dzięki! Wiadomość trafiła do twórcy gry.',
    refJoined: n => `${n} dołączył(a) do gry z twojego zaproszenia! Oboje dostajecie +1 serce i +1 szybki start. A gdy znajomy przejdzie pierwszy pokój, dostaniesz darmowy Drugi oddech.`,
    refRoom: n => `🎉 ${n} ma już za sobą pierwszy pokój! Prezent za zaproszenie znajomego: darmowy Drugi oddech 🌬, już czeka w grze.`,
    thanksGot: n => `🎃 ${n} dziękuje! Obojgu +20 dyń w rankingu plonów.`,
    heroGift: n => `🎁 Pawsling daje ci bohatera: ${n}! Otwórz grę, bohater czeka na liście bohaterów. Dodaj go do drużyny.`,
    harvestWin: (place, n, prize) => `🏆 Święto Dziękczynienia zakończone: zajmujesz ${place}. miejsce (${n} 🎃)! Nagroda: «${prize}». Czeka w sklepie wśród ozdób: załóż ją!`,
    wreaths: ['Złoty wieniec plonów', 'Srebrny wieniec', 'Brązowy wieniec'],
    heist: (n, room) => `🎅 Łapek zwinął ${n} 🎁 z twojego worka i uciekł do pokoju «${room}»! Złap go w 30 minut, a prezenty wrócą z bonusem.`, heistBtn: '🏃 Złap Łapka',
    nyThanksGot: n => `🎁 ${n} składa ci świąteczne życzenia! Obojgu +20 prezentów w rankingu.`, nyWin: (place, n, prize, extra) => `🏆 Noworoczne wydarzenie zakończone: zajmujesz ${place}. miejsce (${n} 🎁)! Nagroda: «${prize}»${extra ? ' ' + extra : ''}. Czeka w sklepie wśród ozdób: załóż ją drużynie.`, nyBoost: (a, h) => `oraz 🛡 ${a} Pancerz i ⏳ ${h} Klepsydra`, nyPrizes: ['Złota gwiazda', 'Srebrna śnieżynka', 'Brązowa śnieżynka'],
    nyCardTitle: '🎄 Noworoczne zaproszenie', nyCardDesc: 'Prezenty pod choinką, kalendarz adwentowy i Złota gwiazda', nyInvite: '🎄 W Pawsling święta! Zbieraj prezenty pod choinką, otwieraj kalendarz adwentowy i walcz o Złotą gwiazdę. Dołącz do mojej drużyny!',
    weekWin: (place, w, p) => `Tydzień nocnej zmiany zakończony: zajmujesz ${place}. miejsce (${w} fal)! Nagroda: ❤️ +${p.heart} Serce+, ⚡ +${p.meter} Szybki start i 🛡 +${p.armor} Pancerz. Już są twoje: włącz je przed dowolnym poziomem.`,
    items: { heart3: ['Serce+ ×3', '+1 serce dla każdego bohatera na 3 poziomy.'], meter3: ['Szybki start ×3', 'Pół paska psot na starcie 3 poziomów.'], armor3: ['Pancerz ×3', 'Tarcza na 25% wytrzymałości mieszkania na 3 poziomy.'], hourglass3: ['Klepsydra ×3', '+3 tury do normy na 3 gwiazdki na 3 poziomy.'], hat_party: ['Czapeczka imprezowa', 'Czapka dla całej drużyny, na zawsze.'], hat_crown: ['Korona', 'Korona dla całej drużyny, na zawsze.'], hat_bow: ['Kokardka', 'Kokardka dla całej drużyny, na zawsze.'], rainbow: ['Tęczowa włóczka', 'Nitki bohaterów mienią się tęczą, na zawsze.'], hero_rex: ['Reks', 'Nowy bohater: pies ratownik, który leczy przyjaciół, których dotknie.'], hero_possum: ['Opi', 'Legendarny bohater: opos, który udaje martwego i zamiast nokautu wstaje ze wszystkimi sercami.'], hero_panda: ['Ognik', 'Legendarny bohater: panda ruda, której cios przebija pancerz, tarcze i lustra.'], hero_spark: ['Iskra', 'Nowa bohaterka: jej ciosy przeskakują piorunem na najbliższego wroga.'] },
    title: 'Drugi oddech', desc: 'Kontynuuj poziom: pełna wytrzymałość mieszkania i wszyscy bohaterowie znów na nogach.',
    start: n => `Cześć, ${n}! Zbuntowane roboty przejęły mieszkanie. Wystrzel koty i szopy jak z procy!`, play: '🐾 Graj',
    cardTitle: 'Zaproś do Pawsling', cardDesc: 'Karta z przyciskiem Graj i twoim zaproszeniem: bonus dla was obojga', textTitle: 'Zaproszenie tekstem', textDesc: 'To samo, ale bez obrazka', recTitle: 'Rzuć wyzwanie', recDesc: 'Pokaż swój rekord i zaproś do jego pobicia', rec: (st, w) => `🏆 Mój rekord w Pawsling: ⭐ ${st}${w ? ` · 🌙 Nocna zmiana: ${w}` : ''}. Pobijesz go?`, share: '📨 Zaproś znajomego', shareText: 'Wybierz czat, a wyślę tam kartę z zaproszeniem. Gdy znajomy dołączy przez nią, oboje dostaniecie +1 serce i +1 szybki start.', startQ: 'Kogo zapraszamy?',
    streakEnds: (n, h) => `🔥 Twoja seria ${n} dni przepadnie za ${h} godz.! Wejdź do Pawsling i odbierz dzisiejszy bonus.`,
    passNight: (name, me, them) => `🌙 ${name} wyprzedza cię w Nocnej zmianie: ${me} wobec twoich ${them}. Odegrasz się?`,
    passStars: (name, me, them) => `⭐ ${name} wyprzedza cię w gwiazdkach: ${me} wobec twoich ${them}. Dogonisz?`, friendsBtn: '🏆 Ranking znajomych',
    chestReady: '🎁 Twoja skrzynia w Pawsling dojrzała i czeka! Otwórz ją i odbierz prezent.',
    missYou: '🐾 Tęsknimy! Koty i szopy mają dla ciebie prezent: ❤️ +1 serce i ⚡ +1 szybki start. Już czeka w grze.' },
  de: { rooms: ['Küche', 'Wohnzimmer', 'Schlafzimmer', 'Badezimmer', 'Balkon', 'Dachboden', 'Garage', 'Keller', 'Dach', 'Garten', 'Serverraum', 'Treppenhaus', 'Lager', 'Fabrik', 'Labor', 'Raumstation', 'Polarstation', 'Unterwasserbasis', 'Kraftwerk', 'U-Bahn', 'Freizeitpark', 'Schrottplatz', 'Stadion', 'Eisbahn', 'Verschneiter Hof', 'Festsaal'], raid: room => `🚨 Alarm! Rebellische Roboter überfallen den Raum: ${room}!\n\nWehr den Überfall in 30 Minuten ab und hol dir einen Bonus: ❤️ +1 Herz und ⚡ +1 Schnellstart.`, raidBtn: '🐾 Überfall abwehren',
    invite: 'Katzen und Waschbären gegen rebellische Roboter! Spiel Pawsling mit mir 🐾',
    sent: 'Danke! Deine Nachricht wurde an den Entwickler weitergeleitet.',
    refJoined: n => `${n} ist über deine Einladung ins Spiel gekommen! Ihr bekommt beide +1 Herz und +1 Schnellstart. Und schafft dein Freund den ersten Raum, bekommst du eine Zweite Luft gratis.`,
    refRoom: n => `🎉 ${n} hat den ersten Raum geschafft! Dein Geschenk fürs Einladen: eine Zweite Luft gratis 🌬, schon im Spiel.`,
    thanksGot: n => `🎃 ${n} sagt danke! Euch beiden +20 Kürbisse in der Ernte-Rangliste.`,
    heroGift: n => `🎁 Pawsling schenkt dir einen Helden: ${n}! Öffne das Spiel, der Held wartet in der Heldenliste. Nimm ihn ins Team.`,
    harvestWin: (place, n, prize) => `🏆 Erntedank ist vorbei: Platz ${place} (${n} 🎃)! Dein Preis: «${prize}». Er liegt im Shop bei deinen Looks: setz ihn auf!`,
    wreaths: ['Goldener Erntekranz', 'Silberkranz', 'Bronzekranz'],
    heist: (n, room) => `🎅 Grapsch hat ${n} 🎁 aus deinem Sack stibitzt und ist in den Raum «${room}» geflohen! Fang ihn in 30 Minuten, dann kommen die Geschenke mit Bonus zurück.`, heistBtn: '🏃 Fang Grapsch',
    nyThanksGot: n => `🎁 ${n} schickt dir Feiertagsgrüße! Euch beiden +20 Geschenke in der Rangliste.`, nyWin: (place, n, prize, extra) => `🏆 Das Neujahrs-Event ist vorbei: Platz ${place} (${n} 🎁)! Dein Preis: «${prize}»${extra ? ' ' + extra : ''}. Er liegt im Shop bei deinen Looks: setz ihn deinem Team auf.`, nyBoost: (a, h) => `dazu 🛡 ${a} Panzer und ⏳ ${h} Sanduhr`, nyPrizes: ['Goldener Stern', 'Silberne Schneeflocke', 'Bronzene Schneeflocke'],
    nyCardTitle: '🎄 Neujahrs-Einladung', nyCardDesc: 'Geschenke unterm Baum, ein Adventskalender und der Goldene Stern', nyInvite: '🎄 Bei Pawsling ist Feiertag! Sammle Geschenke unterm Baum, öffne den Adventskalender und kämpf um den Goldenen Stern. Komm in mein Team!',
    weekWin: (place, w, p) => `Die Nachtschicht-Woche ist vorbei: Platz ${place} (${w} Wellen)! Dein Preis: ❤️ +${p.heart} Herz+, ⚡ +${p.meter} Schnellstart und 🛡 +${p.armor} Panzer. Sie gehören schon dir: schalte sie vor jedem Level ein.`,
    items: { heart3: ['Herz+ ×3', '+1 Herz für jeden Helden, für 3 Level.'], meter3: ['Schnellstart ×3', 'Halbe Unfug-Leiste zu Beginn von 3 Leveln.'], armor3: ['Panzer ×3', 'Ein Schild von 25 % der Wohnungsstärke für 3 Level.'], hourglass3: ['Sanduhr ×3', '+3 Züge auf die 3-Sterne-Norm für 3 Level.'], hat_party: ['Partyhut', 'Ein Hut für das ganze Team, für immer.'], hat_crown: ['Krone', 'Eine Krone für das ganze Team, für immer.'], hat_bow: ['Schleife', 'Eine Schleife für das ganze Team, für immer.'], rainbow: ['Regenbogenwolle', 'Die Fäden der Helden schimmern in Regenbogenfarben, für immer.'], hero_rex: ['Rex', 'Ein neuer Held: ein Rettungshund, der jeden berührten Freund heilt.'], hero_possum: ['Opi', 'Ein legendärer Held: ein Opossum, das sich tot stellt und statt eines K.o. mit allen Herzen aufsteht.'], hero_panda: ['Glut', 'Ein legendärer Held: ein Roter Panda, dessen Treffer Panzer, Schilde und Spiegel durchschlagen.'], hero_spark: ['Funke', 'Eine neue Heldin: ihre Treffer springen als Blitz zum nächsten Gegner.'] },
    title: 'Zweite Luft', desc: 'Spiel weiter: volle Wohnungsstärke und alle Helden wieder auf den Beinen.',
    start: n => `Hallo, ${n}! Rebellische Roboter haben die Wohnung übernommen. Schieß Katzen und Waschbären wie mit einer Schleuder!`, play: '🐾 Spielen',
    cardTitle: 'Zu Pawsling einladen', cardDesc: 'Eine Karte mit Spielen-Knopf und deiner Einladung: ein Bonus für euch beide', textTitle: 'Einladung als Text', textDesc: 'Dasselbe ohne Bild', recTitle: 'Herausfordern', recDesc: 'Zeig deinen Rekord und fordere zum Schlagen heraus', rec: (st, w) => `🏆 Mein Pawsling-Rekord: ⭐ ${st}${w ? ` · 🌙 Nachtschicht: ${w}` : ''}. Schaffst du mehr?`, share: '📨 Freund einladen', shareText: 'Wähl einen Chat, und ich schicke dort eine Einladungskarte hin. Kommt dein Freund darüber ins Spiel, bekommt ihr beide +1 Herz und +1 Schnellstart.', startQ: 'Wen laden wir ein?',
    streakEnds: (n, h) => `🔥 Deine Serie von ${n} Tagen endet in ${h} Std.! Öffne Pawsling und hol dir den Tagesbonus.`,
    passNight: (name, me, them) => `🌙 ${name} liegt in der Nachtschicht vor dir: ${me} gegen deine ${them}. Holst du dir das zurück?`,
    passStars: (name, me, them) => `⭐ ${name} liegt bei den Sternen vor dir: ${me} gegen deine ${them}. Holst du auf?`, friendsBtn: '🏆 Freunde-Rangliste',
    chestReady: '🎁 Deine Pawsling-Truhe ist reif und wartet! Öffne sie und hol dir das Geschenk.',
    missYou: '🐾 Wir vermissen dich! Die Katzen und Waschbären haben ein Geschenk für dich: ❤️ +1 Herz und ⚡ +1 Schnellstart. Es liegt schon im Spiel.' },
  es: { rooms: ['Cocina', 'Salón', 'Dormitorio', 'Baño', 'Balcón', 'Desván', 'Garaje', 'Sótano', 'Tejado', 'Jardín', 'Sala de servidores', 'Escalera', 'Almacén', 'Fábrica', 'Laboratorio', 'Estación espacial', 'Estación polar', 'Base submarina', 'Central eléctrica', 'Metro', 'Parque de atracciones', 'Desguace', 'Estadio', 'Pista de hielo', 'Patio nevado', 'Salón festivo'], raid: room => `🚨 ¡Alerta! ¡Los robots rebeldes asaltan la habitación: ${room}!\n\nRechaza el asalto en 30 minutos y gana un bonus: ❤️ +1 corazón y ⚡ +1 inicio rápido.`, raidBtn: '🐾 Rechazar el asalto',
    invite: '¡Gatos y mapaches contra robots rebeldes! Juega Pawsling conmigo 🐾',
    sent: '¡Gracias! Tu mensaje se ha enviado al desarrollador.',
    refJoined: n => `¡${n} se unió al juego con tu invitación! Los dos recibís +1 corazón y +1 inicio rápido. Y cuando tu amigo supere la primera sala, recibirás un Segundo aliento gratis.`,
    refRoom: n => `🎉 ¡${n} ya superó la primera sala! Tu regalo por traer a un amigo: un Segundo aliento gratis 🌬, ya está en el juego.`,
    thanksGot: n => `🎃 ¡${n} te da las gracias! +20 calabazas en la cosecha para los dos.`,
    heroGift: n => `🎁 ¡Pawsling te regala un héroe: ${n}! Abre el juego, te espera en la lista de héroes. Añádelo a tu equipo.`,
    harvestWin: (place, n, prize) => `🏆 Terminó Acción de Gracias: quedaste en el puesto ${place} (${n} 🎃). Tu premio: «${prize}». Está en la tienda, en tus looks: ¡póntela!`,
    wreaths: ['Corona dorada de cosecha', 'Corona de plata', 'Corona de bronce'],
    heist: (n, room) => `🎅 Pillo te ha robado ${n} 🎁 del saco y ha huido a la sala «${room}». ¡Atrápalo en 30 minutos y recuperarás los regalos con premio!`, heistBtn: '🏃 Atrapa a Pillo',
    nyThanksGot: n => `🎁 ¡${n} te desea felices fiestas! +20 regalos en la clasificación para los dos.`, nyWin: (place, n, prize, extra) => `🏆 Terminó el evento de Año Nuevo: quedaste en el puesto ${place} (${n} 🎁). Tu premio: «${prize}»${extra ? ' ' + extra : ''}. Está en la tienda, entre tus adornos: ¡que lo luzca tu equipo!`, nyBoost: (a, h) => `y además 🛡 ${a} Armadura y ⏳ ${h} Reloj de arena`, nyPrizes: ['Estrella dorada', 'Copo de plata', 'Copo de bronce'],
    nyCardTitle: '🎄 Invitación de Año Nuevo', nyCardDesc: 'Regalos bajo el árbol, un calendario de Adviento y la Estrella dorada', nyInvite: '🎄 ¡Es fiesta en Pawsling! Recoge regalos bajo el árbol, abre el calendario de Adviento y compite por la Estrella dorada. ¡Únete a mi equipo!',
    weekWin: (place, w, p) => `Terminó la semana del turno de noche: quedaste en el puesto ${place} (${w} oleadas). Tu premio: ❤️ +${p.heart} Corazón+, ⚡ +${p.meter} Inicio rápido y 🛡 +${p.armor} Armadura. Ya son tuyos: actívalos antes de cualquier nivel.`,
    items: { heart3: ['Corazón+ ×3', '+1 corazón para cada héroe durante 3 niveles.'], meter3: ['Inicio rápido ×3', 'Media barra de travesura al empezar 3 niveles.'], armor3: ['Armadura ×3', 'Un escudo del 25 % de la resistencia del piso durante 3 niveles.'], hourglass3: ['Reloj de arena ×3', '+3 turnos al límite de 3 estrellas durante 3 niveles.'], hat_party: ['Gorro de fiesta', 'Un gorro para todo el equipo, para siempre.'], hat_crown: ['Corona', 'Una corona para todo el equipo, para siempre.'], hat_bow: ['Lazo', 'Un lazo para todo el equipo, para siempre.'], rainbow: ['Hilo arcoíris', 'Los hilos de los héroes brillan con los colores del arcoíris, para siempre.'], hero_rex: ['Rex', 'Un nuevo héroe: un perro de rescate que cura a cada amigo que toca.'], hero_possum: ['Opi', 'Un héroe legendario: una zarigüeya que se hace la muerta y se levanta con todos los corazones en vez de un K.O.'], hero_panda: ['Brasa', 'Un héroe legendario: un panda rojo cuyos golpes atraviesan armaduras, escudos y espejos.'], hero_spark: ['Chispa', 'Una nueva heroína: sus golpes saltan como un rayo al enemigo más cercano.'] },
    title: 'Segundo aliento', desc: 'Continúa el nivel: resistencia completa y todos los héroes de nuevo en pie.',
    start: n => `¡Hola, ${n}! Los robots rebeldes han tomado el piso. ¡Lanza a los gatos y mapaches como con un tirachinas!`, play: '🐾 Jugar',
    cardTitle: 'Invitar a Pawsling', cardDesc: 'Una tarjeta con botón Jugar y tu invitación: un bonus para los dos', textTitle: 'Invitación en texto', textDesc: 'Lo mismo, sin imagen', recTitle: 'Lanzar un reto', recDesc: 'Muestra tu récord y reta a superarlo', rec: (st, w) => `🏆 Mi récord en Pawsling: ⭐ ${st}${w ? ` · 🌙 Turno de noche: ${w}` : ''}. ¿Lo superas?`, share: '📨 Invitar a un amigo', shareText: 'Elige un chat y enviaré allí una tarjeta de invitación. Cuando tu amigo entre por ella, los dos recibiréis +1 corazón y +1 inicio rápido.', startQ: '¿A quién invitamos?',
    streakEnds: (n, h) => `🔥 ¡Tu racha de ${n} días termina en ${h} h! Entra en Pawsling y recoge el bonus de hoy.`,
    passNight: (name, me, them) => `🌙 ${name} te supera en el Turno de noche: ${me} frente a tus ${them}. ¿Lo recuperas?`,
    passStars: (name, me, them) => `⭐ ${name} te supera en estrellas: ${me} frente a tus ${them}. ¿Lo alcanzas?`, friendsBtn: '🏆 Clasificación de amigos',
    chestReady: '🎁 ¡Tu cofre de Pawsling ya está listo y te espera! Ábrelo y recoge el regalo.',
    missYou: '🐾 ¡Te echamos de menos! Los gatos y mapaches te guardan un regalo: ❤️ +1 corazón y ⚡ +1 inicio rápido. Ya está en el juego.' },
};
const text = code => TEXT[(code || '').slice(0, 2)] || TEXT.en;
// texts in the language the player chose in the game, or their Telegram app language before they have played
async function userText(env, from) {
  await ensureTables(env.DB);
  const row = from ? await env.DB.prepare('SELECT lang FROM notify WHERE user_id = ?1').bind(from.id).first() : null;
  return text((row && row.lang) || (from && from.language_code));
}

export default {
  async fetch(req, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url), path = url.pathname;
    if (req.method !== 'POST' || !['/board', '/invoice', '/inventory', '/use', '/daily', '/challenge', '/share', '/notify', '/raid', '/chest', '/album', '/quest', '/chal', '/subscribed', '/event', '/thanks', '/prefs', '/achieve', '/advent', '/tg'].includes(path)) return json({ error: 'not found' }, 404);

    if (path === '/tg') {
      // only Telegram knows the secret we gave it in setWebhook
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await hookSecret(env)) return new Response('forbidden', { status: 403 });
      let upd = null;
      try { upd = await req.json(); await onUpdate(env, upd); } catch (e) {
        console.log('update failed', e && e.message);
        // a payment that was not recorded must come again: Telegram repeats an update answered with an error
        if (upd && upd.message && upd.message.successful_payment) return new Response('retry', { status: 500 });
      }
      return new Response('ok');
    }

    let body;
    try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
    if (!body || typeof body !== 'object') return json({ error: 'bad json' }, 400);
    const user = await verify(body.initData, env.BOT_TOKEN);
    if (!user || !user.id) return json({ error: 'unauthorized' }, 401);
    try { await ensureHook(env, url.origin); } catch (e) { console.log('webhook check failed', e && e.message); }

    if (path === '/invoice') {
      const item = ITEMS[body.item];
      if (!item) return json({ error: 'unknown item' }, 400);
      const t = text(body.lang || user.language_code);
      const [title, description] = (t.items && t.items[body.item]) || [t.title, t.desc];
      const r = await tg(env, 'createInvoiceLink', {
        title, description, currency: 'XTR',
        payload: JSON.stringify({ item: body.item, u: user.id }),
        prices: [{ label: title, amount: item.stars }],
      });
      if (!r.ok) return json({ error: 'invoice failed' }, 502);
      return json({ link: r.result });
    }
    if (path === '/inventory') return json({ items: await inventory(env.DB, user.id) });
    if (path === '/use') {
      if (!BOOSTERS.includes(body.item)) return json({ error: 'not a booster' }, 400);
      await ensureTables(env.DB);
      const r = await env.DB.prepare('UPDATE inventory SET count = count - 1 WHERE user_id = ?1 AND item = ?2 AND count > 0')
        .bind(user.id, body.item).run();
      return json({ ok: r.meta.changes > 0, items: await inventory(env.DB, user.id) });
    }

    if (path === '/daily') return json(await daily(env, user, body));
    if (path === '/subscribed') {
      // the news channel gift: a heart, once, if Telegram says the player is in the channel (the bot is an admin there)
      await ensureTables(env.DB);
      const row = await env.DB.prepare('SELECT lang FROM notify WHERE user_id = ?1').bind(user.id).first();
      const channel = newsChat(env, body.lang || (row && row.lang) || user.language_code);
      if (!channel) return json({ ok: false, reward: null, channel: null });
      if (await env.DB.prepare('SELECT 1 AS x FROM subs WHERE user_id = ?1').bind(user.id).first()) return json({ ok: true, reward: null, items: await inventory(env.DB, user.id), channel });
      const cm = await tg(env, 'getChatMember', { chat_id: channel, user_id: user.id });
      const st = cm.ok ? cm.result : {};
      if (!(['member', 'administrator', 'creator'].includes(st.status) || (st.status === 'restricted' && st.is_member))) return json({ ok: false, reward: null, channel });
      const r = await env.DB.prepare('INSERT OR IGNORE INTO subs (user_id, chat, at) VALUES (?1, ?2, ?3)').bind(user.id, channel, Math.floor(Date.now() / 1000)).run();
      const reward = r.meta.changes > 0 ? SUB_GIFT : null;
      if (reward) await grant(env.DB, user.id, reward);
      return json({ ok: true, reward, items: await inventory(env.DB, user.id), channel });
    }
    if (path === '/event') {
      const ev = eventToday(), level = Number(body.level);
      if (!ev || body.id !== ev.id || !Number.isInteger(level) || level < 1 || level > EV_LEVELS) return json({ error: 'bad event' }, 400);
      await ensureTables(env.DB);
      await env.DB.prepare(`INSERT INTO event_runs (user_id, ev_key, levels, at) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(user_id, ev_key) DO UPDATE SET levels = excluded.levels, at = excluded.at WHERE excluded.levels > event_runs.levels`)
        .bind(user.id, ev.key, level, Math.floor(Date.now() / 1000)).run();
      return json({ ok: true });
    }
    if (path === '/chal') {
      // the weekly challenge: keep the best (fewest turns) win of the week; the first win gives a heart
      const week = weekKey(), turns = clampInt(body.turns, 300);
      await ensureTables(env.DB);
      let first = false;
      if (turns && body.week === week) {
        const now = Math.floor(Date.now() / 1000);
        await env.DB.prepare(`INSERT INTO chal (week, user_id, name, turns, at) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT(week, user_id) DO UPDATE SET name = excluded.name, turns = excluded.turns, at = excluded.at WHERE excluded.turns < chal.turns`)
          .bind(week, user.id, displayName(user), turns, now).run();
        // the album table doubles as a ledger of one-time gifts: 'chal:<week>' marks this week's first win
        const mark = await env.DB.prepare('INSERT OR IGNORE INTO album (user_id, card) VALUES (?1, ?2)').bind(user.id, 'chal:' + week).run();
        first = mark.meta.changes > 0;
        if (first) await grant(env.DB, user.id, CHAL_GIFT);
      }
      return json({ ...(await chalBoard(env.DB, user.id, week)), first, items: await inventory(env.DB, user.id) });
    }
    if (path === '/quest') {
      // a weekly quest is done: its gift, once; the third one of the week adds the bonus
      const id = String(body.id || ''), week = weekKey();
      if (!QUEST_GIFTS[id] || body.week !== week) return json({ error: 'bad quest' }, 400);
      await ensureTables(env.DB);
      // the row goes in only while the week has fewer than three (one statement, so requests at the same moment cannot all pass)
      const r = await env.DB.prepare(`INSERT OR IGNORE INTO quests (user_id, week, quest) SELECT ?1, ?2, ?3
        WHERE (SELECT COUNT(*) FROM quests WHERE user_id = ?1 AND week = ?2) < 3`).bind(user.id, week, id).run();
      let bonus = null;
      if (r.meta.changes > 0) {
        await grant(env.DB, user.id, QUEST_GIFTS[id]);
        const had = await env.DB.prepare('SELECT COUNT(*) AS n FROM quests WHERE user_id = ?1 AND week = ?2').bind(user.id, week).first();
        if (had.n >= 3) {
          const mark = await env.DB.prepare('INSERT OR IGNORE INTO album (user_id, card) VALUES (?1, ?2)').bind(user.id, 'qall:' + week).run();
          if (mark.meta.changes > 0) { bonus = QUESTS_ALL; await grant(env.DB, user.id, bonus); }
        }
      }
      return json({ ok: r.meta.changes > 0, bonus, items: await inventory(env.DB, user.id) });
    }
    if (path === '/thanks') {
      // Thanksgiving: thank a friend once a day, +20 pumpkins for you both and a note from the bot to them
      await ensureTables(env.DB);
      const hk = harvestKey(env, user), to = Number(body.to);
      if (!hk || !Number.isInteger(to) || to === user.id) return json({ error: 'bad thanks' }, 400);
      if (!(await friendIds(env.DB, user.id)).includes(to)) return json({ error: 'not a friend' }, 400);
      const r = await env.DB.prepare('INSERT OR IGNORE INTO thanks (ev, from_id, day, to_id) VALUES (?1, ?2, ?3, ?4)').bind(hk, user.id, utcDay(), to).run();
      if (!r.meta.changes) {
        // someone was thanked today already (maybe on another device): say who, for the tick
        const was = await env.DB.prepare('SELECT to_id FROM thanks WHERE ev = ?1 AND from_id = ?2 AND day = ?3').bind(hk, user.id, utcDay()).first();
        return json({ ok: false, to: was ? was.to_id : null });
      }
      const now = Math.floor(Date.now() / 1000);
      for (const id of [user.id, to]) await env.DB.prepare(`INSERT INTO harvest (ev, user_id, bonus, at) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(ev, user_id) DO UPDATE SET bonus = bonus + excluded.bonus`).bind(hk, id, THANKS_BONUS, now).run();
      const fl = { lang: await langOf(env.DB, to) };
      const ft = text(fl && fl.lang), fs = seasonAt();
      try { await tg(env, 'sendMessage', { chat_id: to, text: (fs && fs.s.id === 'newyear' ? ft.nyThanksGot : ft.thanksGot)(displayName(user)) }); } catch (e) {}
      return json({ ok: true });
    }
    if (path === '/advent') {
      // one window a day while the event runs (the owner's preview counts apart); gifts go onto the event board
      await ensureTables(env.DB);
      const c = seasonAt(), key = harvestKey(env, user);
      if (!c || !key || !c.s.advent) return json({ error: 'no advent' }, 400);
      const day = utcDay();
      let r = await env.DB.prepare(`INSERT INTO advent (ev, user_id, n, day) VALUES (?1, ?2, 1, ?3)
        ON CONFLICT(ev, user_id) DO UPDATE SET n = advent.n + 1, day = excluded.day WHERE substr(advent.day, 1, 10) <> excluded.day AND advent.n < ?4`)
        .bind(key, user.id, day, ADVENT_GIFTS.length).run();
      // a second window the same day for a player who is behind the calendar and has won a level today (the game says so);
      // it is marked by a '+' after the day, so there is one a day at most
      const today = adventDay(c), max = Math.min(ADVENT_GIFTS.length, today);
      if (!r.meta.changes && body.win) r = await env.DB.prepare("UPDATE advent SET n = n + 1, day = ?3 || '+' WHERE ev = ?1 AND user_id = ?2 AND day = ?3 AND n < ?4")
        .bind(key, user.id, day, max).run();
      const row = await env.DB.prepare('SELECT n, day FROM advent WHERE ev = ?1 AND user_id = ?2').bind(key, user.id).first();
      const pos = { n: row ? row.n : 0, total: ADVENT_GIFTS.length, day: today, extra: !!row && row.day.endsWith('+') };
      if (!r.meta.changes) return json({ ok: false, ...pos, items: await inventory(env.DB, user.id) });
      const g = ADVENT_GIFTS[row.n - 1], { gifts, ...items } = g;
      if (Object.keys(items).length) await grant(env.DB, user.id, items);
      if (gifts) await env.DB.prepare(`INSERT INTO harvest (ev, user_id, bonus, at) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(ev, user_id) DO UPDATE SET bonus = bonus + excluded.bonus`).bind(key, user.id, gifts, Math.floor(Date.now() / 1000)).run();
      return json({ ok: true, ...pos, reward: g, items: await inventory(env.DB, user.id) });
    }
    if (path === '/achieve') {
      // an achievement pays once: a boss level on three stars (an Hourglass), a whole room on three stars (an Armour)
      // several at once (the game sends again the ones that did not get through), each only for a boss level or a room
      // that is open, and only with at least the stars it takes to get there
      const keys = [...new Set((Array.isArray(body.keys) ? body.keys : [body.key]).map(k => String(k || '')))].slice(0, 80);
      await ensureTables(env.DB);
      const p = await env.DB.prepare('SELECT stars FROM players WHERE id = ?1').bind(user.id).first();
      const stars = Math.max(p ? p.stars : 0, clampInt(body.stars, LIMITS.stars));
      const got = [];
      for (const key of keys) {
        const m = /^(boss3|room3):(\d{1,3})$/.exec(key), need = m ? achNeed(m[1], Number(m[2])) : null;
        if (need == null || stars < need) continue;
        const r = await env.DB.prepare('INSERT OR IGNORE INTO album (user_id, card) VALUES (?1, ?2)').bind(user.id, 'ach:' + key).run();
        if (r.meta.changes > 0) { await grant(env.DB, user.id, { [m[1] === 'boss3' ? 'hourglass' : 'armor']: 1 }); got.push(key); }
      }
      return json({ ok: got.length > 0, got, items: await inventory(env.DB, user.id) });
    }
    if (path === '/prefs') {
      // the picked team and the settings, so every device gets them; the newer stamp wins for each
      await ensureTables(env.DB);
      const maxAt = Date.now() + DAY, stamp = v => { const n = Math.floor(Number(v)); return n > 0 && n <= maxAt ? n : 0; };
      const teamOk = Array.isArray(body.team) && body.team.length <= 7 && body.team.every(x => typeof x === 'string' && x.length <= 12);
      const team = teamOk ? JSON.stringify(body.team) : null, teamAt = teamOk ? stamp(body.teamAt) : 0;
      const p = body.prefs && typeof body.prefs === 'object' ? JSON.stringify(body.prefs) : null, prefs = p && p.length <= 500 ? p : null, prefsAt = prefs ? stamp(body.prefs.at) : 0;
      await env.DB.prepare(`INSERT INTO sync_state (user_id, team, team_at, prefs, prefs_at) VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT(user_id) DO UPDATE SET
          team = CASE WHEN excluded.team_at > team_at THEN excluded.team ELSE team END, team_at = MAX(team_at, excluded.team_at),
          prefs = CASE WHEN excluded.prefs_at > prefs_at THEN excluded.prefs ELSE prefs END, prefs_at = MAX(prefs_at, excluded.prefs_at)`)
        .bind(user.id, team, teamAt, prefs, prefsAt).run();
      return json({ ok: true });
    }
    if (path === '/album') {
      // a card reached a new tier: its gift, once
      const type = String(body.type || ''), tier = Math.floor(Number(body.tier));
      if (!ALBUM_TYPES.includes(type) || !(tier >= 1 && tier <= 3)) return json({ error: 'bad card' }, 400);
      await ensureTables(env.DB);
      const r = await env.DB.prepare('INSERT OR IGNORE INTO album (user_id, card) VALUES (?1, ?2)').bind(user.id, type + ':' + tier).run();
      if (r.meta.changes > 0) await grant(env.DB, user.id, ALBUM_GIFTS[tier]);
      return json({ ok: r.meta.changes > 0, reward: r.meta.changes > 0 ? ALBUM_GIFTS[tier] : null, items: await inventory(env.DB, user.id) });
    }
    if (path === '/chest') {
      // open the chest if it is ripe; either way answer with when the next one is ready
      await ensureTables(env.DB);
      const now = Math.floor(Date.now() / 1000), next = now + CHEST_HOURS * 3600;
      const r = await env.DB.prepare('UPDATE chests SET ready_at = ?3 WHERE user_id = ?1 AND ready_at <= ?2').bind(user.id, now, next).run();
      let reward = null;
      if (r.meta.changes > 0) { reward = rollChest(); await grant(env.DB, user.id, reward); }
      const row = await env.DB.prepare('SELECT ready_at FROM chests WHERE user_id = ?1').bind(user.id).first();
      return json({ ok: !!reward, reward, readyAt: (row ? row.ready_at : now) * 1000, items: await inventory(env.DB, user.id) });
    }
    if (path === '/notify') {
      await ensureTables(env.DB);
      const now = Math.floor(Date.now() / 1000);
      await env.DB.prepare(`INSERT INTO notify (user_id, enabled, lang, tz, room, last_seen) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, lang = excluded.lang, tz = excluded.tz, room = excluded.room, last_seen = excluded.last_seen, blocked = 0`)
        .bind(user.id, body.on ? 1 : 0, String(body.lang || user.language_code || '').slice(0, 5), clampTz(body.tz), clampRoom(body.room), now).run();
      return json({ ok: true, on: !!body.on });
    }
    if (path === '/raid') {
      await ensureTables(env.DB);
      const now = Math.floor(Date.now() / 1000), id = Math.floor(Number(body.id)) || 0;
      // a minute of grace for a win that lands just as the timer runs out
      const r = await env.DB.prepare('UPDATE raids SET done = ?3 WHERE id = ?1 AND user_id = ?2 AND done IS NULL AND expires + 60 >= ?3')
        .bind(id, user.id, now).run();
      const hl = await env.DB.prepare('SELECT ev, loot FROM heist_loot WHERE raid_id = ?1').bind(id).first();
      if (hl) {
        // Grabby caught: the stolen gifts come back with a bonus, and the ones picked up in the battle (a few at most)
        const back = r.meta.changes > 0 ? hl.loot + HEIST_BONUS + HEIST_PICK * clampInt(body.got, 10) : 0;
        if (back) await env.DB.prepare(`INSERT INTO harvest (ev, user_id, bonus, at) VALUES (?1, ?2, ?3, ?4)
          ON CONFLICT(ev, user_id) DO UPDATE SET bonus = bonus + excluded.bonus`).bind(hl.ev, user.id, back, now).run();
        return json({ ok: r.meta.changes > 0, late: r.meta.changes === 0, heist: true, back, items: await inventory(env.DB, user.id) });
      }
      if (r.meta.changes > 0) await grant(env.DB, user.id, RAID_GIFT);
      return json({ ok: r.meta.changes > 0, late: r.meta.changes === 0, reward: RAID_GIFT, items: await inventory(env.DB, user.id) });
    }
    if (path === '/share') {
      if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
      const r = await tg(env, 'savePreparedInlineMessage', {
        user_id: user.id, allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true,
        result: inviteCard(text(body.lang || user.language_code), user.id),
      });
      return r.ok ? json({ id: r.result.id }) : json({ error: 'share failed' }, 502);
    }
    if (path === '/challenge') {
      if (!['heart', 'meter'].includes(body.reward)) return json({ error: 'bad reward' }, 400); // the daily challenge pays only these
      await ensureTables(env.DB);
      const today = utcDay();
      const r = await env.DB.prepare(`INSERT INTO daily (user_id, streak, challenge_day, lang) VALUES (?1, 0, ?2, ?3)
        ON CONFLICT(user_id) DO UPDATE SET challenge_day = excluded.challenge_day WHERE daily.challenge_day IS NOT excluded.challenge_day`)
        .bind(user.id, today, user.language_code || '').run();
      if (r.meta.changes > 0) await grant(env.DB, user.id, { [body.reward]: 1 });
      return json({ ok: r.meta.changes > 0, items: await inventory(env.DB, user.id) });
    }

    await ensureTables(env.DB);
    const raw = { night: clampInt(body.night, LIMITS.night), stars: clampInt(body.stars, LIMITS.stars), week: clampInt(body.week, LIMITS.night) };
    const { night, stars, week, harvest: hv, hk } = await paceResults(env, user, raw, clampInt(body.harvest, HARVEST_CAP));
    if (night || stars) await save(env, user, night, stars);
    if (clampInt(body.levels, 500) >= REF_ROOM_LEVELS) await refRoomDone(env, user);
    if (hk && hv) await env.DB.prepare(`INSERT INTO harvest (ev, user_id, own, at) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(ev, user_id) DO UPDATE SET own = MAX(own, excluded.own), at = excluded.at`).bind(hk, user.id, hv, Math.floor(Date.now() / 1000)).run();
    if (week) await saveWeek(env.DB, user, week);

    if (body.board === 'week') return json(await weekBoard(env.DB, user.id));
    if (body.board === 'friends') return json(await friendsBoard(env.DB, user.id));
    if (body.board === 'chal') return json(await chalBoard(env.DB, user.id, weekKey()));
    if (body.board === 'harvest') return json(await harvestBoard(env, user));
    if (body.board !== 'night' && body.board !== 'stars') return json({ ok: true });
    return json(await board(env.DB, body.board, user.id));
  },

  async scheduled(event, env, ctx) { ctx.waitUntil(event.cron === '5 0 * * 1' ? awardWeek(env) : Promise.all([new Date().getUTCDay() === 1 ? awardWeek(env) : null, sendRaids(env), sendStreakReminders(env), sendChestPings(env), sendMissYou(env), sendChannelPosts(env), awardHarvest(env)])); },
};

// ---------- daily bonus, challenge, invites ----------
let botName = null;
async function daily(env, user, body = {}) {
  const db = env.DB;
  await ensureTables(db);
  // remember when this player was last here (raids skip people who are playing anyway)
  const now = Math.floor(Date.now() / 1000);
  // raid alerts are on by default; a player can turn them off with the bell in the game
  await db.prepare('INSERT OR IGNORE INTO notify (user_id, enabled, lang, tz, room, last_seen) VALUES (?1, 1, ?2, ?3, ?4, ?5)')
    .bind(user.id, String(body.lang || user.language_code || '').slice(0, 5), clampTz(body.tz), clampRoom(body.room), now).run();
  // the game's language wins over the Telegram app's, so the bot follows a language switch in the game
  await db.prepare("UPDATE notify SET last_seen = ?2, tz = ?3, room = ?4, lang = COALESCE(NULLIF(?5, ''), lang) WHERE user_id = ?1")
    .bind(user.id, now, clampTz(body.tz), clampRoom(body.room), String(body.lang || '').slice(0, 5)).run();
  const nrow = await db.prepare('SELECT enabled, lang FROM notify WHERE user_id = ?1').bind(user.id).first();
  await gameHeist(db, user.id, body.room, now);
  const raid = await db.prepare('SELECT r.id, r.room, r.expires, (SELECT loot FROM heist_loot WHERE raid_id = r.id) AS loot FROM raids r WHERE r.user_id = ?1 AND r.done IS NULL AND r.expires > ?2 ORDER BY r.id DESC LIMIT 1').bind(user.id, now).first();
  // the latest alert of the last two days, when its time ran out: the game tells about it once
  const last = raid ? null : await db.prepare('SELECT r.id, r.room, r.expires, r.done, (SELECT loot FROM heist_loot WHERE raid_id = r.id) AS loot FROM raids r WHERE r.user_id = ?1 ORDER BY r.id DESC LIMIT 1').bind(user.id).first();
  const missed = last && !last.done && last.expires > now - 2 * 86400 ? { id: last.id, room: last.room, loot: last.loot || 0 } : null;
  await db.prepare('INSERT OR IGNORE INTO chests (user_id, ready_at) VALUES (?1, ?2)').bind(user.id, now).run();
  const chest = await db.prepare('SELECT ready_at FROM chests WHERE user_id = ?1').bind(user.id).first();
  const today = utcDay(), yesterday = utcDay(Date.now() - DAY);
  const row = await db.prepare('SELECT last_day, streak, challenge_day FROM daily WHERE user_id = ?1').bind(user.id).first();
  const known = row || await db.prepare('SELECT 1 AS x FROM players WHERE id = ?1').bind(user.id).first();
  let claimed = false, streak = row ? row.streak : 0, reward = null, gifted = false, bonus = null;
  const srow = await db.prepare('SELECT run FROM streaks WHERE user_id = ?1').bind(user.id).first();
  let run = srow ? srow.run : streak; // players from before this counter start from their 7-day position
  if (!row || row.last_day !== today) {
    const next = row && row.last_day === yesterday ? row.streak % DAILY.length + 1 : 1;
    const r = await db.prepare(`INSERT INTO daily (user_id, last_day, streak, lang) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(user_id) DO UPDATE SET last_day = excluded.last_day, streak = excluded.streak, lang = excluded.lang
      WHERE daily.last_day IS NOT excluded.last_day`)
      .bind(user.id, today, next, user.language_code || '').run();
    streak = next;
    if (r.meta.changes > 0) {
      reward = DAILY[next - 1]; await grant(db, user.id, reward); claimed = true;
      run = row && row.last_day === yesterday ? run + 1 : 1;
      await db.prepare('INSERT INTO streaks (user_id, run) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET run = excluded.run').bind(user.id, run).run();
      if (run % STREAK_GIFT_DAYS === 0) {
        const hat = await db.prepare("SELECT count FROM inventory WHERE user_id = ?1 AND item = 'hat_party' AND count > 0").bind(user.id).first();
        bonus = hat ? { wind: 1 } : { hat_party: 1 };
        await grant(db, user.id, bonus);
      }
    }
  }
  // a brand-new player: remember where they came from (ref_<id> is kept as ref)
  if (!known && user.start) await db.prepare('INSERT OR IGNORE INTO sources (user_id, src, at) VALUES (?1, ?2, ?3)')
    .bind(user.id, user.start.replace(/^ref_\d+$/, 'ref').replace(/^raid_\d+$/, 'raid').slice(0, 40), now).run();
  // a brand-new player who came through a friend's link
  const m = /^ref_(\d+)$/.exec(user.start || '');
  if (!known && m && Number(m[1]) !== user.id) {
    const inviter = Number(m[1]);
    const r = await db.prepare('INSERT OR IGNORE INTO referrals (user_id, ref_by, at) VALUES (?1, ?2, ?3)').bind(user.id, inviter, Math.floor(Date.now() / 1000)).run();
    if (r.meta.changes > 0) {
      await grant(db, user.id, REF_GIFT); await grant(db, inviter, REF_GIFT); gifted = true;
      const il = { lang: await langOf(db, inviter) };
      await tg(env, 'sendMessage', { chat_id: inviter, text: text(il && il.lang).refJoined(displayName(user)) });
    }
  }
  const inv = await db.prepare('SELECT COUNT(*) AS n FROM referrals WHERE ref_by = ?1').bind(user.id).first();
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  const news = newsChat(env, (nrow && nrow.lang) || user.language_code), newsUrl = channelUrl(news); // the game opens it by @username
  const newsDone = !!await db.prepare('SELECT 1 AS x FROM subs WHERE user_id = ?1').bind(user.id).first();
  const st = await db.prepare('SELECT team, team_at, prefs, prefs_at FROM sync_state WHERE user_id = ?1').bind(user.id).first();
  const sync = st ? { team: st.team ? JSON.parse(st.team) : undefined, teamAt: st.team_at, prefs: st.prefs ? JSON.parse(st.prefs) : undefined } : null;
  const ac = seasonAt(), ak = harvestKey(env, user);
  const arow = ac && ak && ac.s.advent ? await db.prepare('SELECT n, day FROM advent WHERE ev = ?1 AND user_id = ?2').bind(ak, user.id).first() : null;
  const advent = ac && ak && ac.s.advent ? { n: arow ? arow.n : 0, today: !!arow && arow.day.slice(0, 10) === utcDay(), total: ADVENT_GIFTS.length, day: adventDay(ac), extra: !!arow && arow.day === utcDay() + '+' } : null;
  return { advent, claimed, streak, run, bonus, chestAt: chest.ready_at * 1000, reward, gifted, challengeDone: !!row && row.challenge_day === today, invited: inv.n, bot: botName, preview: isAdmin(env, user), sync,
    notify: !!(nrow && nrow.enabled), raid: raid ? { id: raid.id, room: raid.room, expires: raid.expires * 1000, loot: raid.loot || 0 } : null, missed,
    items: await inventory(db, user.id), today, weekEnds: weekStart() + 7 * DAY, news: newsUrl ? news : null, newsDone };
}
// an invited player has won the first room: the inviter's gift, once per invited player
async function refRoomDone(env, user) {
  const db = env.DB, ref = await db.prepare('SELECT ref_by, at FROM referrals WHERE user_id = ?1').bind(user.id).first();
  if (!ref) return;
  if (Math.floor(Date.now() / 1000) - ref.at < REF_ROOM_MIN_S) return; // four levels take longer than that
  const r = await db.prepare('INSERT OR IGNORE INTO ref_rooms (user_id, at) VALUES (?1, ?2)').bind(user.id, Math.floor(Date.now() / 1000)).run();
  if (!r.meta.changes) return;
  await grant(db, ref.ref_by, REF_ROOM_GIFT);
  const il = { lang: await langOf(db, ref.ref_by) };
  await tg(env, 'sendMessage', { chat_id: ref.ref_by, text: text(il && il.lang).refRoom(displayName(user)) });
}
const grantStmts = (db, id, g) => Object.entries(g).map(([k, n]) => db.prepare(
  'INSERT INTO inventory (user_id, item, count) VALUES (?1, ?2, ?3) ON CONFLICT(user_id, item) DO UPDATE SET count = count + excluded.count',
).bind(id, k, n));
async function grant(db, id, g) {
  const st = grantStmts(db, id, g);
  if (st.length) await db.batch(st);
}
// the game's language for a player: the one picked in the game, else Telegram's
async function langOf(db, id) {
  const r = await db.prepare('SELECT (SELECT lang FROM notify WHERE user_id = ?1) AS a, (SELECT lang FROM daily WHERE user_id = ?1) AS b').bind(id).first();
  return (r && (r.a || r.b)) || '';
}

// ---------- results that cannot grow faster than the game allows ----------
// value -> at most: the last one + slack + perMin for every minute since it last went up, counting at most maxMin minutes
// (so a long pause does not store up room for a jump). A real player stays far below (Night Shift's best so far: 29 waves);
// one who played offline for a while catches up over the next posts, as the game sends its whole total each time
const PACE = { stars: [15, 9, 120], night: [15, 2, 60], week: [15, 2, 60], harvest: [60, 15, 60] };
function paced(kind, val, old, since, now) {
  const [slack, perMin, maxMin] = PACE[kind], mins = Math.min(maxMin, Math.max(0, now - (since || now)) / 60);
  const cap = (old || 0) + slack + Math.floor(perMin * mins);
  return val > cap ? cap : val;
}
async function paceResults(env, user, raw, harvestRaw) {
  const db = env.DB, now = Math.floor(Date.now() / 1000), hk = harvestKey(env, user);
  const p = await db.prepare('SELECT night, stars, night_at, stars_at FROM players WHERE id = ?1').bind(user.id).first();
  const wk = await db.prepare('SELECT night, at FROM weekly WHERE week = ?1 AND user_id = ?2').bind(weekKey(), user.id).first();
  const h = hk && harvestRaw ? await db.prepare('SELECT own, at FROM harvest WHERE ev = ?1 AND user_id = ?2').bind(hk, user.id).first() : null;
  const out = {
    stars: paced('stars', raw.stars, p && p.stars, p && p.stars_at, now),
    night: paced('night', raw.night, p && p.night, p && p.night_at, now),
    // a week's first result: one long run at most (half an hour), and never above the player's best of all time
    week: paced('week', raw.week, wk && wk.night, wk ? wk.at : now - 1800, now),
    harvest: hk && harvestRaw ? paced('harvest', harvestRaw, h && h.own, h ? h.at : now - 600, now) : 0, hk,
  };
  out.week = Math.min(out.week, Math.max(out.night, p ? p.night : 0));
  const cut = ['stars', 'night', 'week'].filter(k => out[k] < raw[k]).map(k => `${k} ${raw[k]} → ${out[k]}`);
  if (out.harvest < harvestRaw && hk) cut.push(`harvest ${harvestRaw} → ${out.harvest}`);
  if (cut.length) {
    // the owner hears about a player once a day
    const mark = await db.prepare('INSERT OR IGNORE INTO album (user_id, card) VALUES (?1, ?2)').bind(user.id, 'pace:' + utcDay()).run();
    if (mark.meta.changes > 0) await notifyAdmin(env, `⚠️ Завеликий стрибок результату, обрізано: ${buyer(user)}\n${cut.join('\n')}`);
  }
  return out;
}

// ---------- weekly Night Shift tournament ----------
async function saveWeek(db, user, night) {
  await db.prepare(`INSERT INTO weekly (week, user_id, name, lang, night, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(week, user_id) DO UPDATE SET name = excluded.name, lang = excluded.lang,
      at = CASE WHEN excluded.night > weekly.night THEN excluded.at ELSE weekly.at END,
      night = MAX(weekly.night, excluded.night)`)
    .bind(weekKey(), user.id, displayName(user), user.language_code || '', night, Math.floor(Date.now() / 1000)).run();
}
async function weekBoard(db, id) {
  const wk = weekKey();
  const top = await db.prepare(`SELECT user_id AS id, name, night AS value FROM weekly WHERE week = ?1 AND night > 0 ORDER BY night DESC, at ASC LIMIT ${TOP}`).bind(wk).all();
  const me = await db.prepare('SELECT night AS value, at FROM weekly WHERE week = ?1 AND user_id = ?2').bind(wk, id).first();
  let mine = null;
  if (me && me.value > 0) {
    const ahead = await db.prepare('SELECT COUNT(*) AS n FROM weekly WHERE week = ?1 AND (night > ?2 OR (night = ?2 AND at < ?3))').bind(wk, me.value, me.at).first();
    mine = { rank: ahead.n + 1, value: me.value };
  }
  return { board: 'week', top: top.results.map((r, i) => ({ rank: i + 1, name: r.name, value: r.value, me: r.id === id })), me: mine,
    endsAt: weekStart() + 7 * DAY };
}
async function awardWeek(env) {
  const db = env.DB;
  await ensureTables(db);
  const wk = weekKey(Date.now() - 3 * DAY); // the cron runs early on Monday: award the week that just ended
  if (await db.prepare('SELECT 1 AS x FROM week_awards WHERE week = ?1').bind(wk).first()) return;
  const top = await db.prepare('SELECT user_id, lang, night FROM weekly WHERE week = ?1 AND night > 0 ORDER BY night DESC, at ASC LIMIT 3').bind(wk).all();
  for (const [i, r] of top.results.entries()) {
    // each winner once, even if a run stops halfway and the next one starts over
    const paid = await db.prepare('INSERT OR IGNORE INTO album (user_id, card) VALUES (?1, ?2)').bind(r.user_id, 'wk:' + wk).run();
    if (!paid.meta.changes) continue;
    await grant(db, r.user_id, WEEK_PRIZES[i]);
    try { await tg(env, 'sendMessage', { chat_id: r.user_id, text: text(r.lang).weekWin(i + 1, r.night, WEEK_PRIZES[i]) }); } catch {}
  }
  await db.prepare('INSERT OR IGNORE INTO week_awards (week, at) VALUES (?1, ?2)').bind(wk, Math.floor(Date.now() / 1000)).run();
}

// ---------- Telegram Bot API ----------
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try { return await r.json(); } catch (e) { return { ok: false, description: 'HTTP ' + r.status }; }
}
// the webhook secret is derived from the bot token, so there is nothing extra to configure
async function hookSecret(env) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode('pawsling-hook:' + env.BOT_TOKEN));
  return hex(new Uint8Array(d)).slice(0, 48);
}
let hookReady = false; // per isolate: check the webhook once, not on every request
async function ensureHook(env, origin) {
  if (hookReady) return;
  const url = origin + '/tg';
  const info = await tg(env, 'getWebhookInfo', {});
  const want = ['message', 'pre_checkout_query', 'inline_query', 'my_chat_member'];
  const have = (info.ok && info.result.allowed_updates) || [];
  if (!(info.ok && info.result.url === url) || want.some(k => !have.includes(k))) {
    await tg(env, 'setWebhook', { url, secret_token: await hookSecret(env), allowed_updates: want });
  }
  hookReady = true;
}
let tablesReady = false;
async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS players (id INTEGER PRIMARY KEY, name TEXT NOT NULL, night INTEGER NOT NULL DEFAULT 0,
      stars INTEGER NOT NULL DEFAULT 0, night_at INTEGER NOT NULL DEFAULT 0, stars_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_night ON players (night DESC, night_at ASC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_stars ON players (stars DESC, stars_at ASC)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS purchases (charge_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
      item TEXT NOT NULL, stars INTEGER NOT NULL, at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS inventory (user_id INTEGER NOT NULL, item TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, item))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS daily (user_id INTEGER PRIMARY KEY, last_day TEXT, streak INTEGER NOT NULL DEFAULT 0,
      challenge_day TEXT, lang TEXT)`),
    db.prepare('CREATE TABLE IF NOT EXISTS referrals (user_id INTEGER PRIMARY KEY, ref_by INTEGER NOT NULL, at INTEGER NOT NULL)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS weekly (week TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, lang TEXT,
      night INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (week, user_id))`),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_weekly ON weekly (week, night DESC, at ASC)'),
    db.prepare('CREATE TABLE IF NOT EXISTS week_awards (week TEXT PRIMARY KEY, at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS refunds (charge_id TEXT PRIMARY KEY, at INTEGER NOT NULL)'),
    // days in a row, uncapped (daily.streak only cycles through the seven login rewards)
    db.prepare('CREATE TABLE IF NOT EXISTS streaks (user_id INTEGER PRIMARY KEY, run INTEGER NOT NULL DEFAULT 0)'),
    // the day a player last got a streak reminder, and the day they last got a friend note (one of each a day at most)
    db.prepare('CREATE TABLE IF NOT EXISTS pings (user_id INTEGER PRIMARY KEY, streak_day TEXT, friend_day TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS chests (user_id INTEGER PRIMARY KEY, ready_at INTEGER NOT NULL, ping_day TEXT)'),
    // when a player away for days was last sent the 'we miss you' gift
    db.prepare('CREATE TABLE IF NOT EXISTS comebacks (user_id INTEGER PRIMARY KEY, at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ref_rooms (user_id INTEGER PRIMARY KEY, at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS sync_state (user_id INTEGER PRIMARY KEY, team TEXT, team_at INTEGER NOT NULL DEFAULT 0, prefs TEXT, prefs_at INTEGER NOT NULL DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS harvest (ev TEXT NOT NULL, user_id INTEGER NOT NULL, own INTEGER NOT NULL DEFAULT 0, bonus INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (ev, user_id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS thanks (ev TEXT NOT NULL, from_id INTEGER NOT NULL, day TEXT NOT NULL, to_id INTEGER NOT NULL, PRIMARY KEY (ev, from_id, day))'),
    db.prepare('CREATE TABLE IF NOT EXISTS harvest_awards (ev TEXT PRIMARY KEY, at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS heist_loot (raid_id INTEGER PRIMARY KEY, ev TEXT NOT NULL, loot INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS advent (ev TEXT NOT NULL, user_id INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0, day TEXT, PRIMARY KEY (ev, user_id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS album (user_id INTEGER NOT NULL, card TEXT NOT NULL, PRIMARY KEY (user_id, card))'),
    db.prepare('CREATE TABLE IF NOT EXISTS quests (user_id INTEGER NOT NULL, week TEXT NOT NULL, quest TEXT NOT NULL, PRIMARY KEY (user_id, week, quest))'),
    db.prepare(`CREATE TABLE IF NOT EXISTS chal (week TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, turns INTEGER NOT NULL,
      at INTEGER NOT NULL, PRIMARY KEY (week, user_id))`),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_chal ON chal (week, turns ASC, at ASC)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS notify (user_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, lang TEXT, tz INTEGER NOT NULL DEFAULT 0,
      room INTEGER NOT NULL DEFAULT 0, last_seen INTEGER, last_raid INTEGER, blocked INTEGER NOT NULL DEFAULT 0)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS raids (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, room INTEGER NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, done INTEGER)`),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_raids_user ON raids (user_id, id)'),
    // channel posts already made (one per slot), and where new players came from (their first start_param)
    db.prepare('CREATE TABLE IF NOT EXISTS channel_posts (chat TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, msg_id INTEGER, PRIMARY KEY (chat, key))'),
    db.prepare('CREATE TABLE IF NOT EXISTS sources (user_id INTEGER PRIMARY KEY, src TEXT NOT NULL, at INTEGER NOT NULL)'),
    // who has taken the news channel gift (once per player)
    // the community group's topics, made by /chan group
    db.prepare('CREATE TABLE IF NOT EXISTS group_topics (chat TEXT NOT NULL, key TEXT NOT NULL, thread_id INTEGER NOT NULL, PRIMARY KEY (chat, key))'),
    db.prepare('CREATE TABLE IF NOT EXISTS subs (user_id INTEGER PRIMARY KEY, chat TEXT NOT NULL, at INTEGER NOT NULL)'),
    // seasonal events: the furthest level each player has won in each year's run (ev_key: halloween-2026)
    db.prepare('CREATE TABLE IF NOT EXISTS event_runs (user_id INTEGER NOT NULL, ev_key TEXT NOT NULL, levels INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, ev_key))'),
    db.prepare(`CREATE TABLE IF NOT EXISTS raid_runs (at INTEGER PRIMARY KEY, checked INTEGER NOT NULL, sent INTEGER NOT NULL,
      failed INTEGER NOT NULL, err TEXT)`),
  ]);
  tablesReady = true;
}
async function inventory(db, id) {
  await ensureTables(db);
  const rows = await db.prepare('SELECT item, count FROM inventory WHERE user_id = ?1 AND count > 0').bind(id).all();
  return Object.fromEntries(rows.results.map(r => [r.item, r.count]));
}
// the invite: a picture, a line of text and a Play button carrying the sender's referral link
// Telegram keeps a picture it has once loaded from an address for good: raise PIC_V whenever pictures in promo/ are redrawn
const PIC_V = '?v=3';
const ART = 'https://vitaliivepsha.github.io/pawsling/promo/', CARD = 'invite-card-1280x720.jpg', CARD_THUMB = 'invite-card-640x360.jpg';
const playKb = (t, uid) => ({ inline_keyboard: [[{ text: t.play, url: `https://t.me/${botName}?startapp=ref_${uid}` }]] });
function inviteCard(t, uid, caption = t.invite, id = 'invite-' + uid) {
  return { type: 'photo', id, photo_url: ART + CARD + PIC_V, thumbnail_url: ART + CARD_THUMB + PIC_V, photo_width: 1280, photo_height: 720,
    title: t.cardTitle, description: t.cardDesc, caption, reply_markup: playKb(t, uid) };
}
// a word after @the_bot picks the cards' language: a code or a language's name in English, in it, or in Ukrainian
const INLINE_LANGS = {
  uk: { words: ['uk', 'ua', 'укр', 'ukr', 'ukrainian'], hint: 'Інша мова: допиши en, pl, de або es' },
  en: { words: ['en', 'eng', 'english', 'англ'], hint: 'Other language: add uk, pl, de or es' },
  pl: { words: ['pl', 'pol', 'polish', 'польськ'], hint: 'Inny język: dopisz uk, en, de lub es' },
  de: { words: ['de', 'deu', 'deutsch', 'german', 'нім'], hint: 'Andere Sprache: schreib uk, en, pl oder es dazu' },
  es: { words: ['es', 'esp', 'español', 'espanol', 'spanish', 'іспан'], hint: 'Otro idioma: añade uk, en, pl o de' },
};
function inlineLang(query) {
  const w = String(query || '').trim().toLowerCase().split(/\s+/)[0];
  if (!w) return null;
  // two-letter codes match exactly, longer words by their start ("англійською", "polski")
  return Object.keys(INLINE_LANGS).find(l => INLINE_LANGS[l].words.some(a => a.length < 3 ? w === a : w.startsWith(a) || (w.length >= 3 && a.startsWith(w)))) || null;
}
// typing @the_bot in any chat: the invite card, the player's record as a challenge, and a text-only invite,
// in the player's language or the one named after the bot's name
async function inlineResults(env, from, query) {
  const lang = inlineLang(query), t = lang ? TEXT[lang] : await userText(env, from), uid = from.id;
  const code = Object.keys(TEXT).find(k => TEXT[k] === t) || 'en', hint = (INLINE_LANGS[code] || INLINE_LANGS.en).hint;
  const p = await env.DB.prepare('SELECT night, stars FROM players WHERE id = ?1').bind(uid).first();
  const out = [inviteCard(t, uid, t.invite, `invite-${uid}-${code}`)];
  const ny = seasonAt();
  if (ny && ny.s.id === 'newyear' && (ny.on || isAdmin(env, from))) out.unshift({ ...inviteCard(t, uid, t.nyInvite, `ny-${uid}-${code}`), title: t.nyCardTitle, description: t.nyCardDesc,
    photo_url: ART + 'invite-newyear-1280x720.jpg' + PIC_V, thumbnail_url: ART + 'invite-newyear-640x360.jpg' + PIC_V });
  if (p && (p.stars || p.night)) out.push({ ...inviteCard(t, uid, t.rec(p.stars, p.night), `record-${uid}-${code}`), title: t.recTitle, description: t.recDesc });
  out.push({ type: 'article', id: `text-${uid}-${code}`, title: t.textTitle, description: `${t.textDesc}\n${hint}`, thumbnail_url: ART + CARD_THUMB + PIC_V,
    input_message_content: { message_text: t.invite }, reply_markup: playKb(t, uid) });
  return out;
}
// the news channel in the player's language (Ukrainian for Ukrainian, English for everyone else)
const newsChat = (env, lang) => chatRef(text(lang) === TEXT.uk ? env.CHANNEL_UK : env.CHANNEL_EN);
function newsKb(env, t) {
  const url = channelUrl(newsChat(env, t === TEXT.uk ? 'uk' : 'en'));
  return url ? [{ text: t === TEXT.uk ? '📣 Новини гри' : '📣 Game news', url }] : [];
}
// the news channel and the community group's topic in the player's language, side by side
async function communityKb(env, t) {
  const row = newsKb(env, t), url = await groupTopicUrl(env, t === TEXT.uk ? 'uk' : 'en');
  if (url) row.push({ text: t === TEXT.uk ? '💬 Спільнота' : '💬 Community', url });
  return row.length ? [row] : [];
}
// a button that opens the chat picker with the invite ready (works once inline mode is on in @BotFather)
const shareKb = t => [{ text: t.share, switch_inline_query_chosen_chat: { query: '', allow_user_chats: true, allow_group_chats: true, allow_channel_chats: false, allow_bot_chats: false } }];
async function onUpdate(env, u) {
  if (u.my_chat_member) {
    if (u.my_chat_member.chat.type !== 'private') return; // the bot made a channel admin is not a player unblocking it
    // a player who blocks the bot gets no more alerts; unblocking lets them come back
    const st = u.my_chat_member.new_chat_member && u.my_chat_member.new_chat_member.status;
    await ensureTables(env.DB);
    await env.DB.prepare('UPDATE notify SET blocked = ?2 WHERE user_id = ?1').bind(u.my_chat_member.from.id, st === 'kicked' ? 1 : 0).run();
    return;
  }
  if (u.inline_query) {
    const q = u.inline_query;
    if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
    await tg(env, 'answerInlineQuery', { inline_query_id: q.id, is_personal: true, cache_time: 60, results: await inlineResults(env, q.from, q.query) });
    return;
  }
  if (u.pre_checkout_query) {
    const q = u.pre_checkout_query;
    let item = null;
    try { item = ITEMS[JSON.parse(q.invoice_payload).item]; } catch {}
    const ok = !!item && q.currency === 'XTR' && q.total_amount === item.stars;
    await tg(env, 'answerPreCheckoutQuery', ok ? { pre_checkout_query_id: q.id, ok: true }
      : { pre_checkout_query_id: q.id, ok: false, error_message: 'This item is no longer available.' });
    return;
  }
  const m = u.message;
  if (!m) return;
  if (m.successful_payment) {
    const p = m.successful_payment;
    let item = '';
    try { item = JSON.parse(p.invoice_payload).item; } catch {}
    await ensureTables(env.DB);
    // the purchase and what it gives go in one batch (a transaction in D1): both land or neither does, and a repeat
    // of the same charge finds it recorded (a plain INSERT, so a repeat running at the same moment fails as a whole)
    const charge = p.telegram_payment_charge_id;
    const seen = () => env.DB.prepare('SELECT 1 AS x FROM purchases WHERE charge_id = ?1').bind(charge).first();
    if (await seen()) return;
    const g = (ITEMS[item] && ITEMS[item].grant) || {};
    try {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO purchases (charge_id, user_id, item, stars, at) VALUES (?1, ?2, ?3, ?4, ?5)')
          .bind(charge, m.from.id, item, p.total_amount, Math.floor(Date.now() / 1000)),
        ...grantStmts(env.DB, m.from.id, g),
      ]);
    } catch (e) {
      if (await seen()) return; // the same charge, recorded by a repeat at the same moment
      throw e;
    }
    await notifyAdmin(env, `💰 ${buyer(m.from)} купує «${itemName(item)}» за ${p.total_amount} ⭐`);
    return;
  }
  if (m.refunded_payment) {
    // a refund takes back what the purchase gave, as far as it is still there
    const p = m.refunded_payment;
    await ensureTables(env.DB);
    const ins = await env.DB.prepare('INSERT OR IGNORE INTO refunds (charge_id, at) VALUES (?1, ?2)')
      .bind(p.telegram_payment_charge_id, Math.floor(Date.now() / 1000)).run();
    if (ins.meta.changes === 0) return;
    const row = await env.DB.prepare('SELECT user_id, item FROM purchases WHERE charge_id = ?1').bind(p.telegram_payment_charge_id).first();
    const g = row && ITEMS[row.item] && ITEMS[row.item].grant;
    if (g) await env.DB.batch(Object.entries(g).map(([k, n]) => env.DB.prepare(
      'UPDATE inventory SET count = MAX(0, count - ?3) WHERE user_id = ?1 AND item = ?2').bind(row.user_id, k, n)));
    await notifyAdmin(env, `↩️ Повернення: ${p.total_amount} ⭐ ${buyer(m.from)}${row ? ` за «${itemName(row.item)}»` : ''}`);
    return;
  }
  if (typeof m.text === 'string' && /^\/raidtest\b/.test(m.text) && isAdmin(env, m.from)) {
    // the owner can try a raid alert right away
    await ensureTables(env.DB);
    const row = await env.DB.prepare('SELECT lang, room FROM notify WHERE user_id = ?1').bind(m.from.id).first();
    const r = await sendRaid(env, m.from.id, (row && row.lang) || (m.from && m.from.language_code), row ? row.room : 0);
    if (!r.ok) await tg(env, 'sendMessage', { chat_id: m.chat.id, text: '⚠️ Не вдалося надіслати нальот: ' + (r.description || '') });
    return;
  }
  if (typeof m.text === 'string' && /^\/heisttest\b/.test(m.text) && isAdmin(env, m.from)) {
    // the owner can try Grabby's heist (on the gift event's key, its preview key before the start)
    await ensureTables(env.DB);
    const row = await env.DB.prepare('SELECT lang, room FROM notify WHERE user_id = ?1').bind(m.from.id).first();
    const hk = harvestKey(env, m.from);
    if (!hk) { await tg(env, 'sendMessage', { chat_id: m.chat.id, text: '⚠️ Зараз немає новорічної події і її перегляду' }); return; }
    const has = await env.DB.prepare('SELECT own + bonus AS v FROM harvest WHERE ev = ?1 AND user_id = ?2').bind(hk, m.from.id).first();
    if (!has || has.v < 20) await env.DB.prepare(`INSERT INTO harvest (ev, user_id, bonus, at) VALUES (?1, ?2, 100, ?3)
      ON CONFLICT(ev, user_id) DO UPDATE SET bonus = bonus + 100`).bind(hk, m.from.id, Math.floor(Date.now() / 1000)).run();
    const r = await sendRaid(env, m.from.id, (row && row.lang) || (m.from && m.from.language_code), row ? row.room : 0, hk);
    if (!r.ok) await tg(env, 'sendMessage', { chat_id: m.chat.id, text: '⚠️ Не вдалося надіслати: ' + (r.description || '') });
    return;
  }
  if (typeof m.text === 'string' && /^\/raidlog\b/.test(m.text) && isAdmin(env, m.from)) {
    const row = await env.DB.prepare('SELECT tz FROM notify WHERE user_id = ?1').bind(m.from.id).first();
    await tg(env, 'sendMessage', { chat_id: m.chat.id, text: await raidLog(env.DB, row ? row.tz : 0) });
    return;
  }
  if (typeof m.text === 'string' && /^\/chan\b/.test(m.text) && isAdmin(env, m.from)) {
    await channelCommand(env, m);
    return;
  }
  if (typeof m.text === 'string' && /^\/gift\b/.test(m.text) && isAdmin(env, m.from)) {
    await giftCommand(env, m);
    return;
  }
  if (typeof m.text === 'string' && /^\/sales\b/.test(m.text) && isAdmin(env, m.from)) {
    await tg(env, 'sendMessage', { chat_id: m.chat.id, text: await salesReport(env.DB) });
    return;
  }
  // starting the bot or allowing it to write lets alerts through again after a block
  if (m.write_access_allowed || (typeof m.text === 'string' && /^\/start\b/.test(m.text))) {
    await ensureTables(env.DB);
    await env.DB.prepare('UPDATE notify SET blocked = 0 WHERE user_id = ?1').bind(m.from.id).run();
    if (m.write_access_allowed) return;
  }
  if (typeof m.text === 'string' && /^\/(start|play)\b/.test(m.text) && env.WEBAPP_URL) {
    const t = await userText(env, m.from);
    await tg(env, 'sendMessage', {
      chat_id: m.chat.id, text: t.start((m.from && m.from.first_name) || ''),
      // web_app buttons only work in private chats; in a group the button opens the Mini App by link
      reply_markup: { inline_keyboard: [[m.chat.type === 'private' ? { text: t.play, web_app: { url: env.WEBAPP_URL } } : { text: t.play, url: `https://t.me/${await ensureBotName(env)}?startapp` }],
        shareKb(t), ...await communityKb(env, t)] },
    });
    return;
  }
  if (typeof m.text === 'string' && /^\/invite\b/.test(m.text)) {
    const t = await userText(env, m.from);
    await tg(env, 'sendMessage', { chat_id: m.chat.id, text: t.shareText, reply_markup: { inline_keyboard: [shareKb(t)] } });
    return;
  }
  // support: players write to the bot, the owner gets the message and answers by replying to it
  if (m.chat && m.chat.type === 'private' && typeof m.text === 'string' && env.ADMIN_ID) {
    if (isAdmin(env, m.from)) {
      const ref = m.reply_to_message && supportMark(m.reply_to_message.text);
      if (!ref) return;
      const r = await tg(env, 'sendMessage', { chat_id: Number(ref[1]), text: `💬 ${m.text}` });
      await tg(env, 'sendMessage', { chat_id: m.chat.id, text: r.ok ? '✅ Відповідь надіслано' : `⚠️ Не вдалося надіслати: ${r.description || ''}` });
      return;
    }
    if (m.text.startsWith('/')) return;
    await notifyAdmin(env, `✉️ ${buyer(m.from)} #u${m.from.id}

${m.text.slice(0, 3500)}

↩️ Відповідь: зроби реплай на це повідомлення`);
    await tg(env, 'sendMessage', { chat_id: m.chat.id, text: text(m.from && m.from.language_code).sent });
  }
}

// a forwarded support message ends its first line with #u<id>; the name before it is the player's own and could hold a
// fake one, so the last mark counts
const supportMark = t => { const all = [...String(t || '').matchAll(/#u(\d+)/g)]; return all.length ? all[all.length - 1] : null; };

// ---------- owner: /gift, a hero from the game itself ----------
// /gift <id> <hero>, or a reply to a player's support message with /gift <hero>; /gift <name> finds the id
const GIFT_HEROES = { possum: 'hero_possum', 'опі': 'hero_possum', 'опосум': 'hero_possum', panda: 'hero_panda', 'вогник': 'hero_panda', 'панда': 'hero_panda',
  spark: 'hero_spark', 'іскра': 'hero_spark', rex: 'hero_rex', 'рекс': 'hero_rex' };
async function giftCommand(env, m) {
  const say = t => tg(env, 'sendMessage', { chat_id: m.chat.id, text: t });
  const args = m.text.trim().split(/\s+/).slice(1);
  const ref = m.reply_to_message && supportMark(m.reply_to_message.text);
  let id = ref ? Number(ref[1]) : null;
  if (!ref && args.length && /^\d+$/.test(args[0])) id = Number(args.shift());
  const item = GIFT_HEROES[(args[args.length - 1] || '').toLowerCase()];
  await ensureTables(env.DB);
  if (!id && args.length && !item) {
    // a name: list the players it matches
    const q = args.join(' ');
    const rows = (await env.DB.prepare('SELECT id, name FROM players WHERE name LIKE ?1 ORDER BY id LIMIT 10').bind('%' + q + '%').all()).results || [];
    return say(rows.length ? `Знайдено:\n${rows.map(r => `${r.name} — ${r.id}`).join('\n')}\n\nДалі: /gift <id> <герой>` : `Нікого з іменем «${q}» не знайдено.`);
  }
  if (!id || !item) return say('🎁 Подарувати героя від імені гри:\n/gift <id> <герой>\nабо реплай на повідомлення гравця: /gift <герой>\n/gift <ім\'я> шукає id\n\nГерої: possum (Опі), panda (Вогник), spark (Іскра), rex (Рекс)');
  const has = await env.DB.prepare('SELECT count FROM inventory WHERE user_id = ?1 AND item = ?2').bind(id, item).first();
  const p = await env.DB.prepare('SELECT name FROM players WHERE id = ?1').bind(id).first();
  const who = `${p ? p.name : 'гравець'} (id ${id})`;
  if (has && has.count > 0) return say(`У ${who} вже є «${itemName(item)}».`);
  await grant(env.DB, id, { [item]: 1 });
  const lr = await env.DB.prepare('SELECT lang FROM notify WHERE user_id = ?1').bind(id).first();
  const t = text(lr && lr.lang);
  const r = await tg(env, 'sendMessage', { chat_id: id, text: t.heroGift((t.items[item] || [])[0] || itemName(item)),
    reply_markup: env.WEBAPP_URL ? { inline_keyboard: [[{ text: t.play, web_app: { url: env.WEBAPP_URL } }]] } : undefined });
  return say(`✅ «${itemName(item)}» подаровано: ${who}.` + (r.ok ? ' Гра надіслала гравцеві повідомлення.' : ` Повідомлення не дійшло (${r.description || 'бот заблоковано?'}), але герой уже в грі.`));
}

// ---------- owner: purchase notifications and /sales ----------
const isAdmin = (env, from) => !!(env.ADMIN_ID && from && String(from.id) === String(env.ADMIN_ID).trim());
const itemName = item => (TEXT.uk.items[item] || [])[0] || (item === 'continue' || item === 'continue2' ? TEXT.uk.title : item || '?');
const buyer = u => `${displayName(u || {})}${u && u.username ? ' @' + u.username : ''} (id ${u ? u.id : '?'})`;
async function notifyAdmin(env, msg) {
  if (!env.ADMIN_ID) return;
  try { await tg(env, 'sendMessage', { chat_id: String(env.ADMIN_ID).trim(), text: msg }); } catch (e) {}
}
async function salesReport(db) {
  await ensureTables(db);
  const now = Math.floor(Date.now() / 1000), paid = 'charge_id NOT IN (SELECT charge_id FROM refunds)';
  const period = async since => db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(stars), 0) AS s FROM purchases WHERE ${paid} AND at >= ?1`).bind(since).first();
  const [d1, d7, d30, all] = await Promise.all([period(now - 86400), period(now - 7 * 86400), period(now - 30 * 86400), period(0)]);
  const back = await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(stars), 0) AS s FROM purchases WHERE charge_id IN (SELECT charge_id FROM refunds)`).first();
  const buyers = await db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM purchases WHERE ${paid}`).first();
  const top = await db.prepare(`SELECT item, COUNT(*) AS n, SUM(stars) AS s FROM purchases WHERE ${paid} GROUP BY item ORDER BY s DESC LIMIT 5`).all();
  const last = await db.prepare(`SELECT p.item, p.stars, p.at, p.user_id, pl.name FROM purchases p LEFT JOIN players pl ON pl.id = p.user_id
    WHERE ${paid.replace('charge_id', 'p.charge_id')} ORDER BY p.at DESC LIMIT 5`).all();
  const line = (label, r) => `${label}: ${r.n} ${r.n === 1 ? 'покупка' : r.n >= 2 && r.n <= 4 ? 'покупки' : 'покупок'} · ${r.s} ⭐`;
  const when = ts => new Date(ts * 1000).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const out = ['📊 Продажі Pawsling', '', line('За 24 год', d1), line('За 7 днів', d7), line('За 30 днів', d30), line('Усього', all),
    `Покупців: ${buyers.n}`];
  if (back.n) out.push(`Повернено: ${back.n} · ${back.s} ⭐ (не враховано вище)`);
  if (top.results.length) { out.push('', 'Найкраще продається:'); for (const r of top.results) out.push(`• ${itemName(r.item)} — ${r.n} × · ${r.s} ⭐`); }
  if (last.results.length) { out.push('', 'Останні покупки:'); for (const r of last.results) out.push(`• ${when(r.at)} · ${itemName(r.item)} · ${r.stars} ⭐ · ${r.name || 'id ' + r.user_id}`); }
  if (!all.n) out.push('', 'Поки що покупок немає.');
  return out.join('\n');
}

// ---------- raids: an alert from the bot, 30 minutes to repel it in the game ----------
const clampTz = v => Math.max(-840, Math.min(840, Math.round(Number(v)) || 0));
const clampRoom = v => Math.max(0, Math.min(ROOMS_N - 1, Math.floor(Number(v)) || 0));
// a heist takes a tenth of the player's gifts (10 to 30); with fewer than 20 there is nothing worth stealing
async function lootOf(db, ev, uid) {
  const h = await db.prepare('SELECT own + bonus AS v FROM harvest WHERE ev = ?1 AND user_id = ?2').bind(ev, uid).first();
  return h && h.v >= 20 ? Math.min(30, Math.max(10, Math.floor(h.v * .1))) : 0;
}
// Grabby in the game itself, for everyone, also those the bot cannot write to: he robs the sack as the player comes in,
// on two days out of three (fixed for the day, so restarting changes nothing), never within 20 hours of another raid
// and not in the event's last hour
async function gameHeist(db, uid, maxRoom, now) {
  const hs = seasonAt(now * 1000);
  if (!hs || !hs.on || hs.s.id !== 'newyear' || hs.b - now * 1000 < 3600000) return;
  if ((uid + Math.floor(now / 86400)) % 3 === 0) return;
  const loot = await lootOf(db, hs.key, uid);
  if (!loot) return;
  const room = Math.floor(Math.random() * (clampRoom(maxRoom) + 1));
  // one statement, so two launches at once cannot both steal
  const ins = await db.prepare(`INSERT INTO raids (user_id, room, created, expires) SELECT ?1, ?2, ?3, ?4
    WHERE NOT EXISTS (SELECT 1 FROM raids WHERE user_id = ?1 AND created > ?5)`).bind(uid, room, now, now + RAID_MIN * 60, now - 20 * 3600).run();
  if (!ins.meta.changes) return;
  await db.batch([
    db.prepare('INSERT INTO heist_loot (raid_id, ev, loot) VALUES (?1, ?2, ?3)').bind(ins.meta.last_row_id, hs.key, loot),
    db.prepare('UPDATE harvest SET bonus = bonus - ?3 WHERE ev = ?1 AND user_id = ?2').bind(hs.key, uid, loot),
    db.prepare('UPDATE notify SET last_raid = ?2 WHERE user_id = ?1').bind(uid, now), // the bot keeps its 20 hours too
  ]);
}
// heistKey: while the gift event runs (or for the owner's test, its preview key) the raid is Grabby's heist instead
async function sendRaid(env, uid, lang, maxRoom, heistKey = null) {
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  const now = Math.floor(Date.now() / 1000), room = Math.floor(Math.random() * (clampRoom(maxRoom) + 1)), t = text(lang);
  const loot = heistKey ? await lootOf(env.DB, heistKey, uid) : 0;
  const ins = await env.DB.prepare('INSERT INTO raids (user_id, room, created, expires) VALUES (?1, ?2, ?3, ?4)').bind(uid, room, now, now + RAID_MIN * 60).run();
  const id = ins.meta.last_row_id;
  if (loot) {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO heist_loot (raid_id, ev, loot) VALUES (?1, ?2, ?3)').bind(id, heistKey, loot),
      env.DB.prepare('UPDATE harvest SET bonus = bonus - ?3 WHERE ev = ?1 AND user_id = ?2').bind(heistKey, uid, loot),
    ]);
  }
  const caption = loot ? t.heist(loot, t.rooms[room]) : t.raid(t.rooms[room]);
  const reply_markup = { inline_keyboard: [[{ text: loot ? t.heistBtn : t.raidBtn, url: `https://t.me/${botName}?startapp=raid_${id}` }]] };
  let r = await tg(env, 'sendPhoto', {
    chat_id: uid, photo: `https://vitaliivepsha.github.io/pawsling/promo/raid/${loot ? 'heist' : 'raid-' + room}.jpg${PIC_V}`, caption, reply_markup,
  });
  // Telegram could not load the picture: the same alert as text
  if (!r.ok && /HTTP URL|web ?page|file identifier|IMAGE|PHOTO/i.test(r.description || '')) r = await tg(env, 'sendMessage', { chat_id: uid, text: caption, reply_markup });
  if (r.ok) await env.DB.prepare('UPDATE notify SET last_raid = ?2 WHERE user_id = ?1').bind(uid, now).run();
  else {
    // the alert did not go out: nothing was stolen
    if (loot) await env.DB.batch([
      env.DB.prepare('UPDATE harvest SET bonus = bonus + ?3 WHERE ev = ?1 AND user_id = ?2').bind(heistKey, uid, loot),
      env.DB.prepare('DELETE FROM heist_loot WHERE raid_id = ?1').bind(id),
    ]);
    await env.DB.prepare('DELETE FROM raids WHERE id = ?1').bind(id).run();
    if (r.error_code === 403) await env.DB.prepare('UPDATE notify SET blocked = 1 WHERE user_id = ?1').bind(uid).run();
  }
  return r;
}
async function sendRaids(env) {
  const db = env.DB;
  await ensureTables(db);
  const now = Math.floor(Date.now() / 1000), d = new Date();
  const hs = seasonAt(), heistKey = hs && hs.on && hs.s.id === 'newyear' ? hs.key : null; // Grabby steals while the gift event runs
  // alerts are on, not blocked, nothing sent in the last 20 hours, and not playing in the last 2 hours
  const rows = await db.prepare(`SELECT user_id, lang, tz, room FROM notify WHERE enabled = 1 AND blocked = 0
    AND (last_raid IS NULL OR last_raid < ?1) AND (last_seen IS NULL OR last_seen < ?2) ORDER BY RANDOM() LIMIT 300`).bind(now - 20 * 3600, now - 2 * 3600).all();
  let checked = 0, sent = 0, failed = 0, err = null;
  for (const r of rows.results) {
    const hour = Math.floor(((d.getUTCHours() * 60 + d.getUTCMinutes() - r.tz) % 1440 + 1440) % 1440 / 60);
    if (hour < 10 || hour > 20) continue;
    checked++;
    // a surprise hour between 10:00 and 20:00 local; on about a quarter of the days there is no raid at all
    if (Math.random() > .12) continue;
    let res;
    try { res = await sendRaid(env, r.user_id, r.lang, r.room, heistKey); } catch (e) { res = { description: String(e) }; }
    if (res.ok) sent++; else { failed++; err = String(res.description || 'error').slice(0, 200); }
  }
  // a short log of the hourly runs for /raidlog
  await db.batch([
    db.prepare('INSERT OR REPLACE INTO raid_runs (at, checked, sent, failed, err) VALUES (?1, ?2, ?3, ?4, ?5)').bind(now, checked, sent, failed, err),
    db.prepare('DELETE FROM raid_runs WHERE at < ?1').bind(now - 3 * 86400),
  ]);
}
async function raidLog(db, tz) {
  await ensureTables(db);
  const runs = await db.prepare('SELECT * FROM raid_runs ORDER BY at DESC LIMIT 24').all();
  const users = await db.prepare('SELECT enabled, blocked, last_raid FROM notify').all();
  const hm = (t) => new Date((t - tz * 60) * 1000).toISOString().slice(5, 16).replace('T', ' ');
  const u = users.results, on = u.filter((x) => x.enabled && !x.blocked).length;
  const lines = [`🚨 Сигнали: увімкнено ${on} з ${u.length}, заблокували ${u.filter((x) => x.blocked).length}`,
    `Нальотів за добу: ${(await db.prepare('SELECT count(*) n FROM raids WHERE created > ?1').bind(Math.floor(Date.now() / 1000) - 86400).first()).n}`, ''];
  if (!runs.results.length) lines.push('Щогодинних запусків ще не було');
  for (const r of runs.results) lines.push(`${hm(r.at)} — у вікні ${r.checked}, надіслано ${r.sent}${r.failed ? `, помилок ${r.failed}: ${r.err}` : ''}`);
  return lines.join('\n');
}

function clampInt(v, max) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
}

function displayName(u) {
  const last = u.last_name ? ` ${[...u.last_name][0]}.` : '';
  const name = `${u.first_name || u.username || 'Player'}${last}`.trim();
  return [...name].slice(0, 24).join('');
}

async function save(env, user, night, stars) {
  const db = env.DB, now = Math.floor(Date.now() / 1000);
  const old = await db.prepare('SELECT night, stars FROM players WHERE id = ?1').bind(user.id).first();
  // SQLite evaluates every SET expression against the old row, so the *_at columns
  // compare with the previous best before it is replaced.
  await db.prepare(`
    INSERT INTO players (id, name, night, stars, night_at, stars_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      night_at = CASE WHEN excluded.night > players.night THEN excluded.night_at ELSE players.night_at END,
      night = MAX(players.night, excluded.night),
      stars_at = CASE WHEN excluded.stars > players.stars THEN excluded.stars_at ELSE players.stars_at END,
      stars = MAX(players.stars, excluded.stars),
      updated_at = excluded.updated_at
  `).bind(user.id, displayName(user), night, stars, now).run();
  // friends this player has just passed hear about it
  const was = { night: old ? old.night : 0, stars: old ? old.stars : 0 };
  if (night > was.night || stars > was.stars) {
    try { await tellPassedFriends(env, user, was, { night: Math.max(night, was.night), stars: Math.max(stars, was.stars) }); } catch (e) {}
  }
}
async function chalBoard(db, id, week) {
  const top = await db.prepare('SELECT user_id, name, turns FROM chal WHERE week = ?1 ORDER BY turns ASC, at ASC LIMIT 20').bind(week).all();
  const me = await db.prepare('SELECT turns, at FROM chal WHERE week = ?1 AND user_id = ?2').bind(week, id).first();
  const total = await db.prepare('SELECT COUNT(*) AS n FROM chal WHERE week = ?1').bind(week).first();
  let mine = null;
  if (me) {
    const ahead = await db.prepare('SELECT COUNT(*) AS n FROM chal WHERE week = ?1 AND (turns < ?2 OR (turns = ?2 AND at < ?3))').bind(week, me.turns, me.at).first();
    mine = { rank: ahead.n + 1, value: me.turns };
  }
  return { board: 'chal', week, total: total.n, top: top.results.map((r, i) => ({ rank: i + 1, name: r.name, value: r.turns, me: r.user_id === id })), me: mine };
}
// friends are the people a player invited and the one who invited them
async function friendIds(db, id) {
  const r = await db.prepare('SELECT ref_by AS f FROM referrals WHERE user_id = ?1 UNION SELECT user_id AS f FROM referrals WHERE ref_by = ?1').bind(id).all();
  return r.results.map(x => x.f).filter(f => f !== id).slice(0, 200);
}
async function friendsBoard(db, id) {
  const ids = [id, ...await friendIds(db, id)];
  const rows = await db.prepare(`SELECT id, name, stars, night FROM players WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
  const list = rows.results.sort((a, b) => b.stars - a.stars || b.night - a.night), champ = await champions(db);
  // friends see each other's ids so they can thank each other at Thanksgiving; thanked: already thanked someone today
  const tr = await db.prepare('SELECT to_id FROM thanks WHERE from_id = ?1 AND day = ?2').bind(id, utcDay()).first(), thanked = !!tr;
  return { board: 'friends', friends: ids.length - 1, thanked, thankedTo: tr ? tr.to_id : null, top: list.map((r, i) => ({ rank: i + 1, id: r.id === id ? undefined : r.id, name: r.name, value: r.stars, night: r.night, me: r.id === id, champ: champ.has(r.id) })), me: null };
}
// players who hold the gold harvest wreath or the golden star get a trophy next to their name
async function champions(db) {
  const r = await db.prepare("SELECT user_id FROM inventory WHERE item IN ('hat_wreath_gold', 'hat_star_gold') AND count > 0").all();
  return new Set(r.results.map(x => x.user_id));
}
// the harvest ranking: own pumpkins + thanks + for each friend who joined during the event 100 and 10% of their own
async function harvestRanking(db, key, from, to) {
  const a = Math.floor(from / 1000), b = Math.floor(to / 1000);
  const rows = await db.prepare(`SELECT h.user_id AS id, COALESCE(p.name, '?') AS name, h.own, h.bonus,
      (SELECT COUNT(*) FROM referrals r WHERE r.ref_by = h.user_id AND r.at >= ?2 AND r.at < ?3) AS refs,
      (SELECT COALESCE(SUM(h2.own), 0) FROM referrals r2 JOIN harvest h2 ON h2.user_id = r2.user_id AND h2.ev = ?1
        WHERE r2.ref_by = h.user_id AND r2.at >= ?2 AND r2.at < ?3) AS refOwn, h.at
    FROM harvest h LEFT JOIN players p ON p.id = h.user_id WHERE h.ev = ?1 ORDER BY h.own + h.bonus DESC LIMIT 2000`).bind(key, a, b).all();
  return rows.results.map(r => ({ id: r.id, name: r.name, value: r.own + r.bonus + REF_PUMPKINS * r.refs + Math.floor(REF_SHARE * r.refOwn), at: r.at }))
    .filter(r => r.value > 0).sort((x, y) => y.value - x.value || x.at - y.at);
}
async function harvestBoard(env, user) {
  await ensureTables(env.DB);
  const c = seasonAt(), key = harvestKey(env, user) || (c && c.key);
  if (!c || !key) return { board: 'harvest', top: [], me: null };
  const a = c.a, b = c.b, list = await harvestRanking(env.DB, key, a, b), champ = await champions(env.DB), i = list.findIndex(r => r.id === user.id);
  return { board: 'harvest', endsAt: b, top: list.slice(0, 50).map((r, k) => ({ rank: k + 1, name: r.name, value: r.value, me: r.id === user.id, champ: champ.has(r.id) })),
    me: i >= 0 ? { rank: i + 1, value: list[i].value } : null };
}
// once the harvest is over: wreaths for the top places and a note to each winner
async function awardHarvest(env) {
  const now = Date.now(), y = new Date(now).getUTCFullYear(), db = env.DB;
  for (const s of SEASONS) for (const yy of [y - 1, y]) {
    // an event that ended in the last three days gets its prizes once
    const a = Date.UTC(yy, s.from[0], s.from[1]), b = Date.UTC(yy + (s.to[0] < s.from[0] ? 1 : 0), s.to[0], s.to[1]);
    if (now < b || now > b + 3 * DAY) continue;
    const key = `${s.id}-${yy}`;
    await ensureTables(db);
    const done = await db.prepare('INSERT OR IGNORE INTO harvest_awards (ev, at) VALUES (?1, ?2)').bind(key, Math.floor(now / 1000)).run();
    if (!done.meta.changes) continue;
    const list = await harvestRanking(db, key, a, b);
    for (let i = 0; i < list.length && i < 20; i++) {
      const r = list[i], tier = i === 0 ? 0 : i < 6 ? 1 : r.value >= BRONZE_MIN ? 2 : -1;
      if (tier < 0) continue;
      const extra = s.top3 && i < 3 ? s.top3[i] : null;
      await grant(db, r.id, { [s.prizes[tier]]: 1, ...(extra || {}) });
      const t = text(await langOf(db, r.id));
      const msg = s.id === 'newyear' ? t.nyWin(i + 1, r.value, t.nyPrizes[tier], extra ? t.nyBoost(extra.armor, extra.hourglass) : '')
        : t.harvestWin(i + 1, r.value, t.wreaths[tier]);
      try { await tg(env, 'sendMessage', { chat_id: r.id, text: msg }); } catch (e) {}
    }
  }
}
// a friend who was ahead and now is behind gets one note a day
async function tellPassedFriends(env, user, was, now) {
  const db = env.DB, ids = await friendIds(db, user.id);
  if (!ids.length) return;
  const rows = await db.prepare(`SELECT p.id, p.night, p.stars, n.lang, n.enabled, n.blocked, g.friend_day FROM players p
    LEFT JOIN notify n ON n.user_id = p.id LEFT JOIN pings g ON g.user_id = p.id WHERE p.id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
  const today = utcDay(), name = displayName(user);
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  for (const f of rows.results) {
    if (f.enabled === 0 || f.blocked === 1 || f.friend_day === today) continue;
    const t = text(f.lang);
    let msg = null;
    if (was.night <= f.night && now.night > f.night) msg = t.passNight(name, now.night, f.night);
    else if (was.stars <= f.stars && now.stars > f.stars) msg = t.passStars(name, now.stars, f.stars);
    if (!msg) continue;
    await db.prepare('INSERT INTO pings (user_id, friend_day) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET friend_day = excluded.friend_day').bind(f.id, today).run();
    const r = await tg(env, 'sendMessage', { chat_id: f.id, text: msg,
      reply_markup: { inline_keyboard: [[{ text: t.friendsBtn, url: `https://t.me/${botName}?startapp=friends` }]] } });
    if (r.error_code === 403) await db.prepare('UPDATE notify SET blocked = 1 WHERE user_id = ?1').bind(f.id).run();
  }
}
// a ripe chest that has waited 2+ hours for a player who hasn't played for 8 hours: one note a day, in the afternoon
async function sendChestPings(env) {
  const db = env.DB;
  await ensureTables(db);
  const now = Math.floor(Date.now() / 1000), d = new Date(), today = utcDay();
  const rows = await db.prepare(`SELECT c.user_id, n.lang, n.tz FROM chests c JOIN notify n ON n.user_id = c.user_id
    WHERE c.ready_at <= ?1 AND n.last_seen < ?2 AND n.last_seen > ?3 AND n.enabled = 1 AND n.blocked = 0 AND (c.ping_day IS NULL OR c.ping_day <> ?4) ORDER BY RANDOM() LIMIT 300`)
    .bind(now - 2 * 3600, now - 8 * 3600, now - 3 * DAY / 1000, today).all();
  if (!rows.results.length) return;
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  for (const r of rows.results) {
    const hour = Math.floor(((d.getUTCHours() * 60 - r.tz) % 1440 + 1440) % 1440 / 60);
    if (hour < 12 || hour > 20) continue;
    await db.prepare('UPDATE chests SET ping_day = ?2 WHERE user_id = ?1').bind(r.user_id, today).run();
    const t = text(r.lang);
    try {
      const res = await tg(env, 'sendMessage', { chat_id: r.user_id, text: t.chestReady,
        reply_markup: { inline_keyboard: [[{ text: t.play, url: `https://t.me/${botName}?startapp=chest` }]] } });
      if (res.error_code === 403) await db.prepare('UPDATE notify SET blocked = 1 WHERE user_id = ?1').bind(r.user_id).run();
    } catch (e) {}
  }
}
// away 3 to 30 days: a small gift goes straight into the inventory, with a note; at most once a week
async function sendMissYou(env) {
  const db = env.DB;
  await ensureTables(db);
  const now = Math.floor(Date.now() / 1000), d = new Date(), wk = 7 * 24 * 3600;
  const rows = await db.prepare(`SELECT n.user_id, n.lang, n.tz FROM notify n LEFT JOIN comebacks b ON b.user_id = n.user_id
    WHERE n.last_seen < ?1 AND n.last_seen > ?2 AND n.enabled = 1 AND n.blocked = 0 AND (b.at IS NULL OR b.at < ?3) ORDER BY RANDOM() LIMIT 300`)
    .bind(now - 3 * 24 * 3600, now - 30 * 24 * 3600, now - wk).all();
  if (!rows.results.length) return;
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  for (const r of rows.results) {
    const hour = Math.floor(((d.getUTCHours() * 60 - r.tz) % 1440 + 1440) % 1440 / 60);
    if (hour < 12 || hour > 20) continue;
    await db.prepare('INSERT INTO comebacks (user_id, at) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET at = excluded.at').bind(r.user_id, now).run();
    const t = text(r.lang);
    try {
      const res = await tg(env, 'sendMessage', { chat_id: r.user_id, text: t.missYou,
        reply_markup: { inline_keyboard: [[{ text: t.play, url: `https://t.me/${botName}?startapp=back` }]] } });
      if (res.ok) await grant(db, r.user_id, MISS_GIFT);
      else if (res.error_code === 403) await db.prepare('UPDATE notify SET blocked = 1 WHERE user_id = ?1').bind(r.user_id).run();
    } catch (e) {}
  }
}
// evening reminder: a streak of 5+ days that will end at the next UTC day change unless the player opens the game
async function sendStreakReminders(env) {
  const db = env.DB;
  await ensureTables(db);
  const d = new Date(), left = 24 - d.getUTCHours(), today = utcDay(), yesterday = utcDay(Date.now() - DAY);
  if (left < 2 || left > 5) return;
  const rows = await db.prepare(`SELECT s.user_id, s.run, n.lang, n.tz FROM streaks s JOIN daily y ON y.user_id = s.user_id
    JOIN notify n ON n.user_id = s.user_id LEFT JOIN pings g ON g.user_id = s.user_id
    WHERE s.run >= 5 AND y.last_day = ?1 AND n.enabled = 1 AND n.blocked = 0 AND (g.streak_day IS NULL OR g.streak_day <> ?2) ORDER BY RANDOM() LIMIT 300`)
    .bind(yesterday, today).all();
  if (!rows.results.length) return;
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  for (const r of rows.results) {
    const hour = Math.floor(((d.getUTCHours() * 60 - r.tz) % 1440 + 1440) % 1440 / 60);
    if (hour < 9 || hour > 22) continue; // not at night
    await db.prepare('INSERT INTO pings (user_id, streak_day) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET streak_day = excluded.streak_day').bind(r.user_id, today).run();
    const t = text(r.lang);
    try {
      const res = await tg(env, 'sendMessage', { chat_id: r.user_id, text: t.streakEnds(r.run, left),
        reply_markup: { inline_keyboard: [[{ text: t.play, url: `https://t.me/${botName}?startapp=streak` }]] } });
      if (res.error_code === 403) await db.prepare('UPDATE notify SET blocked = 1 WHERE user_id = ?1').bind(r.user_id).run();
    } catch (e) {}
  }
}

// ---------- news channels: autoposting from the hourly cron ----------
// CHANNEL_UK / CHANNEL_EN (vars): the channels' @usernames; the bot has to be an admin there that may post.
// A channel stays quiet until the owner's /chan intro posts and pins the welcome post. Times are UTC. Monday 09:00: the week's results and the new weekly challenge; Tuesday, Thursday and
// Saturday 15:00: the next post of CH_FEED (room spotlights and tips, round and round); Friday 15:00: who
// leads the weekly challenge; the first day of a seasonal event: its announcement; three days before it ends, 15:00:
// a reminder with how many players already have its hat (<event>_end, the count from event_runs). Every post is claimed in
// channel_posts first, so a slot is posted once even if the cron overlaps.
// Play buttons carry startapp=ch_<lang>_<kind>; the first visit of a new player records it in `sources`,
// and the owner's /chan shows how many came from each.
const CH_LANGS = { uk: 'CHANNEL_UK', en: 'CHANNEL_EN' };
const CH_FEED_DAYS = [2, 4, 6], CH_HOUR = 15, CH_WEEK_HOUR = 9;
// rooms announced when they appear: from this one on (the older ones were in the game before the channels);
// a room is announced once its raid poster is on Pages, which is also the post's picture
const CH_NEW_FROM = 18;
// rooms that open for everyone at a set time (as SUBWAY_OPEN_AT in game.js): until then the channels act as if they
// were not there, and the announcement goes out on the first cron run after the opening instead of at CH_HOUR
const CH_OPEN = { 19: Date.UTC(2026, 9, 30, 7, 0), 20: Date.UTC(2026, 10, 6, 7, 0), 21: Date.UTC(2026, 10, 13, 7, 0), 22: Date.UTC(2026, 10, 23, 7, 0), 23: Date.UTC(2026, 11, 4, 7, 0), 24: Date.UTC(2026, 11, 11, 7, 0), 25: Date.UTC(2026, 11, 25, 7, 0), 26: Date.UTC(2027, 0, 15, 7, 0) }; // = ROOM_OPEN_AT in game.js
// a room's levels: the first three rooms have 4, the others 6 unless CH_ROOM_SIZE says otherwise (as LEVELS in game.js);
// CH_MID_BOSS: a room's second boss, before its last level
const CH_ROOM_SIZE = { 20: 9, 21: 9, 22: 9, 23: 9, 24: 9, 25: 9, 26: 9 }, CH_MID_BOSS = { 20: 119, 21: 128, 22: 137, 23: 146, 24: 155, 25: 164, 26: 173 };
const roomSize = i => i < 3 ? 4 : CH_ROOM_SIZE[i] || 6;
function roomLevels(i) {
  let first = 1;
  for (let k = 0; k < i; k++) first += roomSize(k);
  return [first, first + roomSize(i) - 1];
}
// the stars an achievement takes at the least: every level before it won (1 star each), and its own on three stars;
// null when there is no such boss level or room, or it is not open yet
const achRoomOpen = i => i >= 0 && (i < ROOMS_N || (CH_OPEN[i] && Date.now() >= CH_OPEN[i]));
function achNeed(kind, n) {
  if (kind === 'room3') { if (!achRoomOpen(n)) return null; const [a] = roomLevels(n); return a - 1 + 3 * roomSize(n); }
  for (let i = 0; achRoomOpen(i); i++) if (roomLevels(i)[1] === n || CH_MID_BOSS[i] === n) return n - 1 + 3;
  return null;
}
// bosses in rooms 0..i: one a room, plus the mid-room ones
const bossCount = i => i + 1 + Object.keys(CH_MID_BOSS).filter(k => Number(k) <= i).length;
const CH_EVENTS = [{ id: 'halloween', from: '10-15', to: '11-05', room: 5 }, { id: 'thanksgiving', from: '11-20', to: '11-29', room: 0, gated: true },
  { id: 'newyear', from: '12-15', to: '01-10', room: 2, gated: true }];
// a gated event posts nothing in the channels until the owner's /chan <event> on (a row on-<event>-<year> under chat '*',
// the year the event's run started: New Year's switch from December still counts in January);
// Thanksgiving (harvest) and New Year (gifts) also get a daily board at CH_HARVEST_HOUR and the winners the day after they end
const CH_HARVEST_HOUR = 18, CH_HARVEST_TOP = 5;
const GATED_KINDS = { boosters: 'boosters', thanksgiving: 'thanksgiving', thanksgiving_end: 'thanksgiving', harvest: 'thanksgiving', harvest_result: 'thanksgiving',
  newyear: 'newyear', newyear_end: 'newyear', gifts: 'newyear', gifts_result: 'newyear' };
const gateKey = (id, ts = Date.now()) => {
  const e = CH_EVENTS.find(x => x.id === id), y = new Date(ts).getUTCFullYear();
  // up to a week after the end of an event that runs over the new year, its switch is last year's (the results post)
  const end = e && e.from > e.to ? Date.UTC(y, Number(e.to.slice(0, 2)) - 1, Number(e.to.slice(3))) + DAY : 0;
  return `on-${id}-${ts < end + 7 * DAY ? y - 1 : y}`;
};
async function gateOpen(db, kind, ts = Date.now()) {
  const sched = CH_SCHEDULED.find(x => 'sched-' + x.id === kind), id = GATED_KINDS[kind] || (sched && sched.gate);
  return !id || !!await db.prepare("SELECT 1 AS x FROM channel_posts WHERE chat = '*' AND key = ?1").bind(gateKey(id, ts)).first();
}
// levels in an event (as EVENT_LEVELS in game.js); the "3 days left" post leaves the hat count out while it is under CH_EV_MIN
const EV_LEVELS = 3, CH_EV_END = 3, CH_EV_MIN = 10;
// the community group's announcement: once per channel, the first day it has CH_GROUP_AT subscribers (checked at CH_GROUP_HOUR)
const CH_GROUP_AT = 100, CH_GROUP_HOUR = 12;
const CH_TEXT = {
  uk: {
    mods: { wind: 'хуртовина', acid: 'кислота', meteors: 'метеорити', fences: 'лазерні бар\'єри', belts: 'конвеєрні стрічки' },
    bosses: ['блендер «Мегамікс»', 'Телебос 3000', 'Будильник-Дзвонар', 'пралька «Барабан»', 'повітродув «Шквал»', 'пилосос-привид', 'Робо-бос 9000', 'павук «Тенета»', 'дрон «Грім»', 'косарка «Стриж»', 'хаб «Розумний дім»', 'ліфт «Експрес»', 'сортувальник «Мегасклад»', 'збирач «Прайм»', 'професор «Колба»', 'командор «Орбіта»', 'снігоочисник «Завірюха»', 'кракен «Глибина»', 'турбіна «Гігават»', 'локомотив «Комета»', ['автомат «Хапун»', 'колесо огляду «Вихор»'], ['кран «Гак»', 'прес «Моноліт»'], ['тренажер «Таран»', 'квотербек «Бліц»'], ['льодозаливник «Глянець»', 'воротар «Стіна»'], ['снігоприбирач «Буран»', 'сніговик «Морозко»'], ['гірлянда «Мерехтінка»', 'ялинка «Зірочка»'], ['3D-окуляри «Ілюзія»', 'проєктор «Блокбастер»']],
    play: '🐾 Грати', medals: ['🥇', '🥈', '🥉'],
    // filled into {levels}, {rooms}, {bosses} and {to} from the newest open room; the hardest room and the finale follow it too
    nLevels: n => `${n} ${ukPl(n, 'рівень', 'рівні', 'рівнів')}`, nRooms: n => `${n} ${ukPl(n, 'кімнаті', 'кімнатах', 'кімнатах')}`, nBosses: n => `${n} ${ukPl(n, 'бос', 'боси', 'босів')}`,
    to: { 18: 'електростанції', 19: 'метро', 20: 'парку атракціонів', 21: 'звалища', 22: 'стадіону', 23: 'ковзанки', 24: 'засніженого двору', 25: 'святкової вітальні', 26: 'кінотеатру' }, names: { 19: 'Метро', 20: 'Парк атракціонів', 21: 'Звалище', 22: 'Стадіон', 23: 'Ковзанка', 24: 'Засніжений двір', 25: 'Святкова вітальня', 26: 'Кінотеатр' },
    hardest: 'Найважча кімната: ', finale: n => ` Це фінал гри: рівень ${n}.`,
    weekHead: '📅 <b>Підсумки тижня в Pawsling</b>',
    night: rows => `🌙 <b>Турнір «Нічної зміни»</b>\n${rows.map((r, i) => `${CH_TEXT.uk.medals[i]} ${r.name} — ${r.night} ${ukWaves(r.night)}`).join('\n')}`,
    chalWon: (name, turns, n) => `⏱ <b>Випробування тижня</b>: найшвидше — ${name}, за ${turns} ход. (учасників: ${n})`,
    chalNew: (room, mods) => `🆕 <b>Нове випробування</b>: «${room}» + ${mods}. Той самий рівень для всіх — хто пройде за найменше ходів?`,
    chalLead: (room, mods, name, turns, n) => `⏱ <b>Випробування тижня</b>: «${room}» + ${mods}\n\nЗараз лідирує ${name} — ${turns} ход. Учасників: ${n}. До кінця тижня ще вихідні. Зможеш швидше?`,
    halloween: '🎃 <b>Хелловін у Pawsling!</b>\n\nРоботи вбралися в гарбузи: три святкові рівні з костюмованими ворогами, а за всі три — ексклюзивний капелюх-гарбуз. Подія триває до 5 листопада.',
    newyear: '🎄 <b>Новий рік у Pawsling: «Подарунки під ялинку»!</b>\n\nТехніка в шапках Санти захопила спальню: три святкові рівні, а за всі три — шапка Санти. Подія триває до 10 січня.\n\n🎁 Рейтинг подарунків: подарунок за кожного збитого робота на будь-якому рівні. Привітай друга на дошці друзів (раз на день, +20 вам обом), а кожен новий друг за твоїм посиланням приносить +100 і 10% своїх подарунків. Перше місце отримає «Золоту зірку», єдину в грі, і 🏆 біля імені; 2–6 місця — «Срібну сніжинку», 7–20 (від 200 🎁) — «Бронзову». Трійці лідерів — ще й 🛡 Броня і ⏳ Пісочний годинник.\n\n🎅 Стережися Хапка: замість нальотів цей злодюжка цупить частину подарунків і тікає в одну з кімнат. Наздожени його за 30 хвилин, і подарунки повернуться з бонусом.\n\n📅 І адвент-календар: щодня нове віконце з подарунком, а за всі 20 — шапка ельфа. Пропущений день не згорає.',
    group: '💬 <b>У Pawsling тепер є спільнота!</b>\n\nОбговорюй рівні, ділися рекордами й скріншотами, питай поради в гілці 🇺🇦 UA. Щось не працює — пиши в 🛠 Technical Support, відповімо там.\n\nА в 📣 Events — події й підсумки тижня.',
    groupChat: '💬 Чат українською', groupSupport: '🛠 Підтримка',
    halloween_end: n => `🎃 <b>Хелловін: залишилося 3 дні!</b>\n\n${n ? `Капелюх-гарбуз уже є в ${n} ${ukPlayersGen(n)}. ` : ''}Три святкові рівні, а за всі три — ексклюзивний капелюх. Подія закінчується 5 листопада, і тоді капелюх не здобути аж до наступного року.`,
    thanksgiving: '🦃 <b>День подяки в Pawsling!</b>\n\nТри святкові рівні на кухні: пироги на полі лікують героїв, кукурудза наповнює шкалу «Бешкету», а бос — духовка «Індичка», що підліковує інших роботів. За всі три — капелюх пілігрима.\n\n🎃 А ще рейтинг урожаю: гарбуз за кожного збитого робота в будь-якому режимі. Подякуй другові на дошці друзів — вам обом +20, а за кожного нового друга за твоїм посиланням +100 і ще 10% його врожаю. Переможець отримає «Золотий вінок урожаю», єдиний у грі. До 29 листопада.',
    thanksgiving_end: n => `🦃 <b>День подяки: залишилося 3 дні!</b>\n\n${n ? `Капелюх пілігрима вже є в ${n} ${ukPlayersGen(n)}. ` : ''}Три святкові рівні — і капелюх твій, а в рейтингу урожаю ще можна наздогнати лідерів. Подія триває до 29 листопада.`,
    harvest: (rows, n) => `🎃 <b>Рейтинг урожаю</b>\n\n${rows}\n\nКожен збитий робот — 🎃. Подякуй другові на дошці друзів (+20 вам обом), а за кожного нового друга за твоїм посиланням — +100 і ще 10% його врожаю. Учасників: ${n}.`,
    sched: {
      'boosters-free': '🎒 <b>Підсилювачі: як отримати безкоштовно</b>\n\nКожен рівень можна пройти без покупок, а підсилювачі допомагають узяти три зірки. Вмикай їх на екрані перед рівнем, кожен діє один рівень:\n• ❤️ Серце+ — +1 серце кожному героєві\n• ⚡ Швидкий старт — шкала «Бешкету» одразу наполовину заповнена\n• 🌀 Друге дихання — продовжити рівень після поразки\n\nДе взяти задарма:\n• скриня на карті кожні 6 годин (а іноді й Друге дихання)\n• щоденний бонус: на 7-й день серії — дихання, серце й старт разом\n• альбом роботів: 10, 50 і 200 перемог над роботом\n• квести тижня: за всі три — Друге дихання\n• перша перемога в тижневому випробуванні\n• підписка на цей канал — забери подарунок на екрані «Щодня»\n• друг за твоїм посиланням пройде першу кімнату — тобі Друге дихання',
      'boosters-new': '🛡 <b>Нові підсилювачі: Броня й Пісочний годинник</b>\n\n• 🛡 Броня — квартира отримує щит на 25% міцності, і удари роботів спершу б\'ють по ньому\n• ⏳ Пісочний годинник — +3 ходи до норми трьох зірок (у «Нічній зміні» не діє)\n\nЗі скрині вони не випадають — їх треба заслужити:\n• перші три зірки на рівні з босом — +1 Пісочний годинник\n• уся кімната на три зірки — +1 Броня\n• турнір «Нічної зміни»: 1 місце тижня — 2 Броні, 2–3 місця — по одній\n\nВмикаються, як і решта, на екрані перед рівнем.',
      'shop-boosters': '⭐ <b>Магазин: підсилювачі</b>\n\nУсі рівні проходяться без покупок. А якщо хочеш швидше до трьох зірок, у магазині є набори за Telegram Stars:\n• ❤️ Серце+ ×3 — 15⭐\n• ⚡ Швидкий старт ×3 — 15⭐\n• 🛡 Броня ×3 — 20⭐\n• ⏳ Пісочний годинник ×3 — 20⭐\n• 🌀 Друге дихання — 10⭐ одразу після поразки (друге за той самий забіг — 20⭐)\n\nІ не забувай про безкоштовні: скриня, щоденний бонус, квести й альбом роботів.',
      'xmas': '🎄 <b>З Різдвом!</b>\n\nСьогодні навіть пилососи поводяться чемно. Ну, майже всі. Коти й єноти Pawsling бажають вам теплого дому, рідних поруч і спокійних свят. Обіймайте своїх хвостатих, а гірлянду тримайте від них подалі.\n\nДякуємо, що граєте з нами! 🐾',
      'newyear-greet': '🎆 <b>З Новим роком!</b>\n\nЗа цей рік ми разом розібрали на гвинтики чимало збунтованої техніки. Нехай у новому році збуваються бажання, рогатка влучає з першого разу, а чайник слухається. А в січні на вас чекає нова кімната. Яка саме, поки секрет 🤫\n\nЩасливого 2027-го від котів і єнотів Pawsling! 🐾',
      'thanksgiving-clip': '🦃 <b>День подяки в Pawsling уже почався!</b>\n\nДо 29 листопада: три святкові рівні на кухні, де пироги лікують героїв, а кукурудза наповнює шкалу «Бешкету». У фіналі — бос Духовка «Індичка». За три рівні — капелюх пілігрима, а в рейтингу урожаю перше місце отримує Золотий вінок, лише один у грі.\n\nГарбузи, капелюхи й бос — у ролику 🎃',
      'shop-heroes': '🐾 <b>Магазин: герої й прикраси</b>\n\n• ⚡ Іскра — її удар перескакує блискавкою на сусіднього робота, 150⭐\n• 🐶 Рекс — пес-рятувальник, що лікує друзів, яких зачепить, 150⭐\n• 🌟 легендарні, по 350⭐: опосум Опі вдає мертвого й замість нокауту встає з усіма серцями, а удар червоної панди Вогника пробиває броню, щити, коробки й дзеркала\n• 🎉 святковий ковпак — 20⭐ (або безкоштовно за 30 днів поспіль)\n• 👑 корона — 40⭐, 🎀 бантик — 20⭐\n• 🌈 райдужна нитка — 25⭐\n\nПрикраси вдягає вся команда, назавжди. А хом\'як Хома приєднується безкоштовно після 24 рівня.',
    },
    gifts: (rows, n) => `🎁 <b>Рейтинг подарунків</b>\n\n${rows}\n\nКожен збитий робот — 🎁. Привітай друга на дошці друзів (раз на день, +20 вам обом), а за кожного нового друга за твоїм посиланням — +100 і ще 10% його подарунків. Учасників: ${n}.`,
    giftsResult: (gold, silver, bronze) => `🏆 <b>Підсумки «Подарунків під ялинку»</b>\n\n🥇 ${gold} — «Золота зірка» і 🏆 біля імені на всіх дошках.${silver ? `\n🥈 Срібні сніжинки: ${silver}.` : ''}${bronze ? `\n🥉 Бронзові сніжинки: ще ${bronze} ${ukPl(bronze, 'гравець', 'гравці', 'гравців')}.` : ''}\n\nТрійка лідерів отримала ще й Броню та Пісочні годинники. З Новим роком і дякуємо всім, хто дарував подарунки!`,
    harvestResult: (gold, silver, bronze) => `🏆 <b>Підсумки Дня подяки</b>\n\n🥇 ${gold} — «Золотий вінок урожаю» і 🏆 біля імені на всіх дошках.${silver ? `\n🥈 Срібні вінки: ${silver}.` : ''}${bronze ? `\n🥉 Бронзові вінки: ще ${bronze} ${ukPl(bronze, 'гравець', 'гравці', 'гравців')}.` : ''}\n\nДякуємо всім, хто збирав урожай!`,
    newyear_end: n => `🎄 <b>Новий рік: залишилося 3 дні!</b>\n\n${n ? `Шапка Санти вже є в ${n} ${ukPlayersGen(n)}. ` : ''}Три святкові рівні — і шапка твоя, а в рейтингу подарунків ще можна наздогнати лідерів. Не забудь сьогоднішнє віконце адвент-календаря. Подія закінчується 10 січня, і тоді шапку не здобути аж до наступної зими.`,
    intro: '🐾 <b>Pawsling</b> — коти та єноти з рогатки проти збунтованої техніки.\n\n{levels}, {bosses}, «Нічна зміна» з турніром щотижня — і все прямо в Telegram, без встановлення.\n\nТут: підсумки турнірів, випробування тижня, події, нові кімнати й поради.',
    room: (i, name, bossLine, what) => `🗺 <b>Кімната ${i + 1}: ${name}</b>\n\n${what}\n\n${bossLine}`,
    boss: b => `Бос: <b>${b}</b>.`, twoBosses: (a, la, b, lb) => `Боси: <b>${a}</b> на ${la}-му рівні й <b>${b}</b> на ${lb}-му.`,
    newRoom: (i, name, bossLine, what, [a, b]) => `🆕 <b>Нова кімната: ${name}!</b>\n\nКімната ${i + 1}, рівні ${a}–${b}. ${what}\n\n${bossLine} Хто першим дійде до кінця?`,
    rooms: [
      'Тут усе почалося: пилососи збунтувалися просто біля холодильника. Порада новачкам: бий у жовтий сенсор — потрійна шкода.',
      'Телевізор оголосив себе королем дивана й скликав пульти та пилососи.',
      'Навіть будильник перейшов на бік роботів. Тепер ніхто не виспиться, доки його не вимкнуть.',
      'Тут слизько, мильно й гамірно, а вороги стають міцнішими.',
      'Свіже повітря й зовсім не свіжі роботи. Перша кімната з шістьма рівнями.',
      'Темно, пильно й моторошно: на горищі завівся привид… пилососа.',
      'Щитоботи ріжуть шкоду сусідам до 35%, а близнюки після удару діляться на двох малюків. Спершу знімай щит!',
      'Тут змішалися всі вороги одразу. Бос після кожної атаки обплутує героя павутиною — той пропускає хід, доки друг його не звільнить пострілом.',
      'Магніти притягують героїв і гнуть постріли. Блискавка боса перескакує на найближчого героя — тримай команду врозтіч.',
      'Кроти через хід ховаються під землю, і постріли котяться над ними. Бос після атаки таранить героя й розштовхує всіх на шляху.',
      '3D-принтери друкують міні-роботів після кожної атаки. Бос розганяє всіх інших роботів, і ті б\'ють на хід раніше.',
      'Бомботи вибухають, коли їх збити, і зачіпають сусідів — можна влаштувати ланцюжок. Бос б\'є вниз по шахті: усі під ним втрачають серце.',
      'Конвеєрні стрічки зносять героїв у польоті, а пакоботи ховаються в коробку. Бос після атаки розвертає стрічки й пришвидшує їх.',
      'Лазерні бар\'єри вмикаються через хід і відбивають героїв, як стіни, а турелі стріляють уздовж усього ряду. Бос відбудовує останнього збитого робота.',
      'Калюжі кислоти забирають серце в того, хто в них стоїть, а тесла-боти б\'ють струмом усіх поруч. Бос розливає нову калюжу під героєм.',
      'Метеорити падають туди, де за хід до того з\'явилися мітки. Варп-боти телепортуються після кожного влучання. Бос наводить метеорити просто на героїв.',
      'Хуртовина щоходу дме з нового боку, а кріоботи заморожують героїв. Бос змітає всю команду туди, куди дме вітер.',
      'Вода щоходу піднімається знизу й гальмує героїв у польоті. Медуза-боти заряджаються за хід до атаки, і герой, що влучить у зарядженого, зупиняється на місці. Бос після кожної атаки здіймає воду одразу на три поділки.',
      'Струмові дуги між клемами вмикаються через хід. Пролетиш крізь увімкнену — удар до кінця польоту у півтора раза сильніший, а хто стоїть на дузі, коли вона вмикається, втрачає серце. Акумулятори щоходу набирають заряд і б\'ють дедалі сильніше, доки влучання їх не розрядить. Бос після атаки заряджає всі акумулятори до максимуму.',
      'По коліях ходять потяги, а лампи на колії показують, скільки ходів лишилось, і червоніють перед потягом. Хто стоїть на коліях, коли проходить потяг, втрачає серце й відлітає вбік, а роботи на коліях втрачають 30% міцності. Поки живий семафор, потяги ходять кожні 2 ходи замість 3. Бос після атаки пускає потяг по колії, де найбільше героїв.',
      'Тут уперше дев\'ять рівнів і два боси. Бампери, як у пінболі, відкидають героя й розганяють його: кожен відскок від бампера додає удару 10%, до +40%. Дзеркальні боти блокують усе, що в них влучає, і щоходу повертаються на чверть оберту, тож бий збоку чи ззаду. Проміжний бос хапає вдареного героя, забирає ще одне серце й кидає його в інше місце, а фінальний після атаки розвертає всі дзеркала до героїв.',
      'Стіни преса щоходу зсуваються з обох боків, і поле вужчає до кінця хвилі. Кого притисне, той втрачає серце, а роботи — 20% міцності; з новою хвилею стіни розходяться. Зламаний брухтобот лишає купу брухту, від якої герої відскакують до кінця хвилі. Проміжний бос скидає дві купи брухту біля вдареного героя, а фінальний після атаки зсуває стіни одразу на дві поділки.',
      'Американський футбол у квартирі! Герой, що зачепить м\'яч, б\'є по ньому, і м\'яч летить далі сам і б\'є роботів, а між стійками воріт угорі — «Тачдаун!» і +30 до шкали «Бешкету». Лайнбекери щоходу біжать до героїв і збивають найближчого з ніг (−1 серце, але не останнє), а поки на полі чирлідер, вони біжать удвічі далі. Проміжний бос після атаки ставить стінку з трьох манекенів між собою й героями, а фінальний кличе на поле до двох лайнбекерів, і всі вони роблять ще один ривок.',
      'Зима прийшла на лід! Герої ковзають далі й частіше відскакують. Хокеїст відбиває героя, що влетів у нього спереду, і бере лише половину шкоди, тож бий збоку чи згори. Заливальник після атаки заливає смугу свіжого льоду, і герой, що її перетне, розганяється. Проміжний бос після атаки перезаливає каток: усі нитки зникають, а з\'являються дві смуги свіжого льоду. Фінальний закривається щитком з одного боку, удар у щиток завдає лише чверть шкоди, а після атаки бос переставляє щиток.',
      'Двір замело снігом, це перша з двох новорічних кімнат! У глибоких кучугурах герої гальмують, тож цілься повз замети. Сніжкомет після атаки кидає в героя сніжку, і посеред поля виростає нова кучугура. Проміжний бос після атаки згрібає весь сніг у стіну з кучугур поперек поля, лишаючи один прохід. Фінальний кидає сніжки, що лишають кучугури, а на двох третинах і на третині міцності губить грудку, яка розкочується полем новим Сніжкометом.',
      'Вітальня прибрана до свята, це друга новорічна кімната! На полі лежать подарунки: герой, що зачепить подарунок, відкриває його, а там серце, шкала «Бешкету» або робот-сюрприз. Лускунчик щоходу то відкриває, то закриває рота: бий, поки рот закритий, бо з відкритим він кусає героя (−1 серце, але не останнє) і бере лише половину шкоди. Проміжний бос після атаки вмикає вогники, і наступні два удари роботів по квартирі стають у півтора раза сильнішими. Фінальний обвішаний кулями-іграшками: кожен удар розбиває кулю, але завдає лише третину шкоди, поки кулі не скінчаться, а після атаки бос вішає нову кулю й кладе під себе подарунок.',
      'Світло гасне, кіно починається! Промінь проєктора щоходу повертається: герой, що пролетить крізь нього до першого відскоку від стіни, стає зіркою й б\'є в півтора раза сильніше. Попкорнер після атаки розсипає попкорн, і зерня збивають героя з курсу. Проміжний бос ховається серед двох своїх копій: тінь є лише у справжнього, а після атаки всі перемішуються. Фінальний після атаки міняє жанр: у бойовику роботи б\'ють сильніше, у жахах у залі темно, а в комедії роботи послизаються, і до їхніх атак на хід більше.',
    ],
    tips: {
      slingshot: '🎯 <b>Як грати</b>\n\nТягни героя назад, цілься й відпускай. Герої відбиваються від стін і прошивають роботів наскрізь — найкращі постріли зачіпають кількох одразу.',
      knots: '🧶 <b>Вузли</b>\n\nПерехрести нитки двох пострілів — і на перетині зав\'яжеться вузол, що вибухає. Кіт + єнот = вогняний вузол (×1,5 шкоди), два коти — мурчальний (ширший), два єноти — сміттєвий (відкладає атаку роботів на хід).',
      bosses: '👾 <b>{bosses}</b>\n\nУ кожної кімнати свій бос зі своїм трюком: павутина, ланцюгова блискавка, кислотні калюжі, метеорити, хуртовина, приплив, перевантаження… Хто з них дався тобі найважче?',
      map: '🗺 <b>{levels} у {rooms}</b>\n\nВід кухні до {to}. Три зірки — якщо вкладешся в норму ходів, а пройдений рівень можна переграти у випробуванні: вороги на 40% міцніші, зате подвійний досвід і корона на карті.',
      heroes: '🐱 <b>Герої ростуть</b>\n\nЗа кожну перемогу герої отримують досвід: до 10 рівня, +4% шкоди за рівень і посилення здібності на 5-му і 10-му. Хом\'як Хома приєднується після 24 рівня — що далі котиться, то сильніше б\'є.',
      night: '🌙 <b>«Нічна зміна»</b>\n\nНескінченні хвилі, бос кожну п\'яту, кімната міняється кожні п\'ять хвиль. Щопонеділка топ-3 тижня отримують призи — а ми публікуємо їхні імена тут.',
      chest: '🎁 <b>Скриня</b>\n\nСкриня на нижній панелі карти дозріває кожні 6 годин: серце, швидкий старт, а інколи й безкоштовне друге дихання. Не забувай забирати!',
      invite: '📨 <b>Грати разом веселіше</b>\n\nЗапроси друга: коли він зайде в гру за твоїм посиланням, ви обидва отримаєте +1 серце і +1 швидкий старт. А коли друг пройде першу кімнату, тобі ще й безкоштовне друге дихання — за кожного запрошеного. У рейтингу друзів видно, хто кого обганяє.',
      album: '🏅 <b>Альбом роботів</b>\n\nКожна перемога над роботом іде в альбом. 10, 50 і 200 перемог роблять картку бронзовою, срібною й золотою — і за кожну дають подарунок.',
      quests: '📋 <b>Квести тижня</b>\n\nНа екрані «Щодня» щотижня три нові цілі: вузли, боси, рівні на три зірки… За кожну — бонус, а за всі три — безкоштовне друге дихання.',
      streak: '🔥 <b>Серія днів</b>\n\nЗаходь щодня: бонус за вхід росте сім днів поспіль, а кожні 30 днів поспіль — святковий капелюх для всієї команди.',
      raids: '🚨 <b>Нальоти</b>\n\nІнколи роботи нападають на одну з кімнат, і бот кличе на допомогу. Відбий нальот за 30 хвилин — і отримаєш серце та швидкий старт.',
    },
  },
  en: {
    mods: { wind: 'blizzard', acid: 'acid', meteors: 'meteors', fences: 'laser fences', belts: 'conveyor belts' },
    bosses: ['Megamix Blender', 'Teleboss 3000', 'Bellringer Alarm', 'Drum Washer', 'Gale Blower', 'Ghost Vacuum', 'Robo-Boss 9000', 'Web-Spinner', 'Thunder Drone', 'Swift Mower', 'Smart Home Hub', 'Express Lift', 'Mega Sorter', 'Assembler Prime', 'Professor Flask', 'Commander Orbit', 'Blizzard Snowplough', 'Kraken Deep', 'Gigawatt Turbine', 'Comet Locomotive', ['Grabber Claw Machine', 'Whirl Ferris Wheel'], ['Hook Crane', 'Monolith Press'], ['Battering Sled', 'Blitz Quarterback'], ['Gloss Resurfacer', 'The Wall Goalie'], ['Blizzard Plough', 'Morozko the Snowman'], ['Twinkle Garland', 'Star Tree'], ['Illusion 3D Glasses', 'Blockbuster Projector']],
    play: '🐾 Play', medals: ['🥇', '🥈', '🥉'],
    nLevels: n => `${n} levels`, nRooms: n => `${n} rooms`, nBosses: n => `${n} bosses`,
    to: { 18: 'the power plant', 19: 'the subway', 20: 'the fun park', 21: 'the junkyard', 22: 'the stadium', 23: 'the ice rink', 24: 'the snowy yard', 25: 'the festive hall', 26: 'the cinema' }, names: { 19: 'Subway', 20: 'Fun park', 21: 'Junkyard', 22: 'Stadium', 23: 'Ice rink', 24: 'Snowy yard', 25: 'Festive hall', 26: 'Cinema' },
    hardest: 'The hardest room: ', finale: n => ` This is the finale of the game: level ${n}.`,
    weekHead: '📅 <b>The week in Pawsling</b>',
    night: rows => `🌙 <b>Night Shift tournament</b>\n${rows.map((r, i) => `${CH_TEXT.en.medals[i]} ${r.name} — ${r.night} waves`).join('\n')}`,
    chalWon: (name, turns, n) => `⏱ <b>Weekly challenge</b>: fastest was ${name}, in ${turns} turns (${n} players)`,
    chalNew: (room, mods) => `🆕 <b>New challenge</b>: ${room} + ${mods}. The same level for everyone: who can win it in the fewest turns?`,
    chalLead: (room, mods, name, turns, n) => `⏱ <b>Weekly challenge</b>: ${room} + ${mods}\n\n${name} leads with ${turns} turns. Players so far: ${n}. There is still the weekend. Can you do it faster?`,
    halloween: '🎃 <b>Halloween in Pawsling!</b>\n\nThe robots dressed up as pumpkins: three spooky levels with costumed enemies, and an exclusive pumpkin hat for beating all three. On until 5 November.',
    newyear: '🎄 <b>New Year in Pawsling: Gifts under the tree!</b>\n\nGadgets in Santa hats took over the bedroom: three festive levels, and the Santa hat for beating all three. On until 10 January.\n\n🎁 The gifts board: a gift for every robot you knock out, on any level. Greet a friend on the friends board (once a day, +20 for you both), and every new friend who joins through your link brings +100 and 10% of their gifts. First place gets the Golden star, the only one in the game, and a 🏆 next to their name; places 2–6 a Silver snowflake, 7–20 (from 200 🎁) a Bronze one. The top three also get 🛡 Armour and ⏳ Hourglasses.\n\n🎅 Watch out for Grabby: instead of raids, this little thief swipes some of your gifts and runs off to one of the rooms. Catch it within 30 minutes and the gifts come back with a bonus.\n\n📅 And an advent calendar: a new window with a gift every day, and the elf hat for all 20. A missed day is never lost.',
    group: '💬 <b>Pawsling has a community now!</b>\n\nTalk about levels, share records and screenshots, and ask for tips in the 🇬🇧 EN topic. Something broken? Write in 🛠 Technical Support and we\'ll answer there.\n\nAnd 📣 Events has the events and the weekly results.',
    groupChat: '💬 English chat', groupSupport: '🛠 Support',
    halloween_end: n => `🎃 <b>Halloween: 3 days left!</b>\n\n${n ? `${n} players already have the pumpkin hat. ` : ''}Three spooky levels, and the exclusive hat for beating all three. The event ends on 5 November, and then the hat is gone until next year.`,
    thanksgiving: '🦃 <b>Thanksgiving in Pawsling!</b>\n\nThree festive kitchen levels: pies on the field heal your heroes, corn fills the Mischief meter, and the boss is the Turkey Oven, which heals the other robots. Beat all three for the pilgrim hat.\n\n🎃 And there is a harvest board: a pumpkin for every robot you knock out, in any mode. Thank a friend on the friends board and you both get +20; every new friend who joins through your link brings +100 and 10% of their harvest. The winner gets the Golden harvest wreath, the only one in the game. Until 29 November.',
    thanksgiving_end: n => `🦃 <b>Thanksgiving: 3 days left!</b>\n\n${n ? `${n} players already have the pilgrim hat. ` : ''}Three festive levels and the hat is yours, and there is still time to catch the leaders on the harvest board. The event ends on 29 November.`,
    harvest: (rows, n) => `🎃 <b>Harvest board</b>\n\n${rows}\n\nEvery robot you knock out is a 🎃. Thank a friend on the friends board (+20 for you both), and every new friend who joins through your link brings +100 and 10% of their harvest. Players: ${n}.`,
    sched: {
      'boosters-free': '🎒 <b>Boosters: how to get them for free</b>\n\nEvery level can be won without buying anything; boosters help you take three stars. Turn them on before a level, each one lasts a level:\n• ❤️ Heart+: +1 heart for every hero\n• ⚡ Quick start: the Mischief meter starts half full\n• 🌀 Second wind: carry on after a loss\n\nWhere to get them for free:\n• the chest on the map, every 6 hours (now and then a Second wind)\n• the daily bonus: day 7 of a streak gives a Second wind, a heart and a quick start\n• the robot album: 10, 50 and 200 wins over a robot\n• weekly quests: all three give a Second wind\n• your first win in the weekly challenge\n• subscribing to this channel: pick up the gift on the Daily screen\n• a friend who joins through your link beats the first room: a Second wind for you',
      'boosters-new': '🛡 <b>New boosters: Armour and Hourglass</b>\n\n• 🛡 Armour: the flat gets a shield of 25% of its strength, and the robots\' hits land on it first\n• ⏳ Hourglass: +3 turns to the three-star par (not in Night Shift)\n\nThey never drop from the chest, they have to be earned:\n• your first three stars on a boss level: +1 Hourglass\n• a whole room on three stars: +1 Armour\n• the Night Shift tournament: #1 of the week gets 2 Armour, #2 and #3 one each\n\nTurn them on before a level, like the others.',
      'shop-boosters': '⭐ <b>Shop: boosters</b>\n\nEvery level can be won without buying anything. If you want three stars sooner, the shop has packs for Telegram Stars:\n• ❤️ Heart+ ×3: 15⭐\n• ⚡ Quick start ×3: 15⭐\n• 🛡 Armour ×3: 20⭐\n• ⏳ Hourglass ×3: 20⭐\n• 🌀 Second wind: 10⭐ right after a loss (a second one in the same run: 20⭐)\n\nAnd don\'t forget the free ones: the chest, the daily bonus, quests and the robot album.',
      'xmas': '🎄 <b>Merry Christmas!</b>\n\nEven the vacuum cleaners are behaving today. Well, most of them. The cats and raccoons of Pawsling wish you a warm home, your loved ones close by and a peaceful holiday. Hug your furry friends, and keep the fairy lights out of their reach.\n\nThank you for playing with us! 🐾',
      'newyear-greet': '🎆 <b>Happy New Year!</b>\n\nTogether we took plenty of rebel gadgets apart this year. May your wishes come true in the new one, may your slingshot hit on the first try, and may your kettle do as it is told. A new room is coming in January. Which one? That is still a secret 🤫\n\nHappy 2027 from the cats and raccoons of Pawsling! 🐾',
      'thanksgiving-clip': '🦃 <b>Thanksgiving in Pawsling has begun!</b>\n\nUntil 29 November: three festive levels in a kitchen where pies heal your heroes and corn fills the Mischief meter. At the end waits the Turkey Oven boss. Win all three for the pilgrim hat, and first place on the harvest board takes the Golden harvest wreath, the only one in the game.\n\nPumpkins, hats and the boss are in the clip 🎃',
      'shop-heroes': '🐾 <b>Shop: heroes and looks</b>\n\n• ⚡ Sparky: her hits arc like lightning to the nearest robot, 150⭐\n• 🐶 Rex: a rescue dog who heals every friend he touches, 150⭐\n• 🌟 legendary, 350⭐ each: Opie the opossum plays dead and gets up with all hearts instead of a knockout, and Ember the red panda hits through armour, shields, boxes and mirrors\n• 🎉 party hat: 20⭐ (or free for 30 days in a row)\n• 👑 crown: 40⭐, 🎀 bow: 20⭐\n• 🌈 rainbow yarn: 25⭐\n\nLooks are for the whole team, forever. And Hammy the hamster joins for free after level 24.',
    },
    gifts: (rows, n) => `🎁 <b>Gifts board</b>\n\n${rows}\n\nEvery robot you knock out is a 🎁. Greet a friend on the friends board (once a day, +20 for you both), and every new friend who joins through your link brings +100 and 10% of their gifts. Players: ${n}.`,
    giftsResult: (gold, silver, bronze) => `🏆 <b>Gifts under the tree: the results</b>\n\n🥇 ${gold}: the Golden star and a 🏆 next to their name on every board.${silver ? `\n🥈 Silver snowflakes: ${silver}.` : ''}${bronze ? `\n🥉 Bronze snowflakes: ${bronze} more ${bronze === 1 ? 'player' : 'players'}.` : ''}\n\nThe top three also got Armour and Hourglasses. Happy New Year, and thanks to everyone who gave gifts!`,
    harvestResult: (gold, silver, bronze) => `🏆 <b>Thanksgiving results</b>\n\n🥇 ${gold}: the Golden harvest wreath and a 🏆 next to their name on every board.${silver ? `\n🥈 Silver wreaths: ${silver}.` : ''}${bronze ? `\n🥉 Bronze wreaths: ${bronze} more ${bronze === 1 ? 'player' : 'players'}.` : ''}\n\nThanks to everyone who brought in the harvest!`,
    newyear_end: n => `🎄 <b>New Year: 3 days left!</b>\n\n${n ? `${n} players already have the Santa hat. ` : ''}Three festive levels and the hat is yours, and there is still time to catch the leaders on the gifts board. Don\'t miss today\'s advent window. The event ends on 10 January, and then the hat is gone until next winter.`,
    intro: '🐾 <b>Pawsling</b>: slingshot cats and raccoons against rebel household robots.\n\n{levels}, {bosses}, a weekly Night Shift tournament, all right inside Telegram with nothing to install.\n\nHere: tournament results, the weekly challenge, events, new rooms and tips.',
    room: (i, name, bossLine, what) => `🗺 <b>Room ${i + 1}: ${name}</b>\n\n${what}\n\n${bossLine}`,
    boss: b => `Boss: <b>${b}</b>.`, twoBosses: (a, la, b, lb) => `Bosses: <b>${a}</b> on level ${la} and <b>${b}</b> on level ${lb}.`,
    newRoom: (i, name, bossLine, what, [a, b]) => `🆕 <b>New room: ${name}!</b>\n\nRoom ${i + 1}, levels ${a}–${b}. ${what}\n\n${bossLine} Who gets to the end first?`,
    rooms: [
      'Where it all began: the vacuums rebelled right by the fridge. A tip for beginners: hit the yellow sensor for triple damage.',
      'The TV declared itself king of the sofa and called in the remotes and vacuums.',
      'Even the alarm clock switched sides. Nobody sleeps until it is switched off.',
      'Slippery, soapy and loud, and the enemies keep getting tougher.',
      'Fresh air and not-so-fresh robots. The first room with six levels.',
      'Dark, dusty and creepy: the attic is haunted by a ghost… of a vacuum.',
      'Shield bots cut damage to their neighbours to 35%, and twins split into two minis when hit. Take the shield down first!',
      'Every enemy type at once. After each attack the boss webs a hero, who skips a turn unless a friend shoots them free.',
      'Magnets pull heroes in and bend their shots. The boss\'s lightning jumps to the closest hero, so keep the team spread out.',
      'Moles dig underground every other turn, and shots roll right over them. The boss charges at the hero it hit and shoves everyone aside.',
      '3D printers print a mini robot after every attack. The boss overclocks every other robot, so they strike a turn sooner.',
      'Bomb bots explode when destroyed and hurt the robots nearby: chain them! The boss strikes down its shaft, and every hero below loses a heart.',
      'Conveyor belts push flying heroes sideways and box bots hide in a box. After each attack the boss reverses every belt and speeds it up.',
      'Laser fences switch on every other turn and bounce heroes like walls; turrets fire along their whole row. The boss rebuilds the last robot you broke.',
      'Acid pools take a heart from anyone standing in them, and tesla bots zap every hero nearby. The boss spills a new pool under a hero.',
      'Meteors land where markers appeared a turn before. Warp bots blink away after every hit. The boss aims meteors right at your heroes.',
      'The blizzard blows from a new side every turn and cryo bots freeze heroes. The boss sweeps the whole team the way the wind blows.',
      'The water rises from the bottom every turn and slows heroes flying through it. Jelly bots charge up the turn before they attack, and a hero that hits a charged one stops dead. After each attack the boss raises the water three marks at once.',
      'Power arcs between the terminals switch on every other turn. Fly through a live one and your hits are 1.5 times stronger for the rest of the flight, but a hero standing on an arc when it switches on loses a heart. Battery bots charge up every turn and hit harder and harder until a hit drains them. After each attack the boss charges every battery to the full.',
      'Trains run along the tracks, and lamps on the track count down the turns and turn red before a train. A hero standing on the tracks when a train passes loses a heart and is thrown aside, and robots on the tracks lose 30% of their health. While a signal bot is alive, trains come every 2 turns instead of 3. After each attack the boss sends a train down the track with the most heroes.',
      'Nine levels and two bosses for the first time. Pinball bumpers bounce heroes off and speed them up: every bounce adds 10% to the hit, up to +40%. Mirror bots block everything that hits them and turn a quarter every turn, so hit them from the side or the back. The mid-boss grabs the hero it hit, takes one more heart and drops them somewhere else, and the final boss turns every mirror toward the heroes after each attack.',
      'The press walls close in from both sides every turn, and the field keeps narrowing until the wave ends. A hero caught between them loses a heart and a robot 20% of its health; a new wave pushes the walls back. A broken scrap bot leaves a pile of scrap that heroes bounce off until the wave ends. The mid-boss drops two scrap piles next to the hero it hit, and the final boss moves the walls two marks at once after each attack.',
      'American football in the flat! A hero who touches the ball kicks it, and the ball flies on by itself, hitting robots; send it between the goalposts at the top for a touchdown and +30 Mischief. Linebackers rush at the heroes every turn and tackle the nearest one (−1 heart, never the last), and while a cheerleader is on the field they run twice as far. The mid-boss sets a wall of three tackling dummies between itself and the heroes after each attack, and the final boss calls up to two linebackers onto the field and gives every one of them an extra rush.',
      'Winter comes to the ice! Heroes slide further and bounce more often. A hockey bot sends back a hero that hits it from the front and takes only half the damage, so hit it from the side or from above. A resurfacer lays a strip of fresh ice after it attacks, and a hero crossing it speeds up. The mid-boss resurfaces the whole rink after each attack: every thread is wiped and two strips of fresh ice appear. The final boss covers one side with its pad, a hit on the pad does only a quarter of the damage, and it moves the pad after each attack.',
      'The yard is snowed in, the first of two New Year rooms! Heroes slow down in deep snowdrifts, so aim around them. A snowball bot throws a snowball at a hero after it attacks, and a new drift grows in the middle of the field. The mid-boss piles all the snow into a wall of drifts across the field after each attack, leaving one gap. The final boss throws snowballs that leave drifts, and at two thirds and one third of its toughness it loses a ball that rolls off across the field as a new snowball bot.',
      'The hall is decked out for the holidays, the second New Year room! Presents lie on the field: a hero who touches one opens it and finds a heart, Mischief or a surprise robot. A nutcracker opens and shuts its mouth every turn: hit it while the mouth is shut, because with it open it bites the hero (−1 heart, never the last) and takes only half the damage. The mid-boss lights up after each attack, and the robots\' next two hits on the flat are one and a half times as strong. The final boss is hung with baubles: every hit breaks one but does only a third of the damage until they run out, and after each attack it hangs a new bauble and puts a present under itself.',
      'Lights down, the film is starting! The projector beam turns every turn: a hero who flies through it before the first bounce off a wall becomes a star and hits one and a half times as hard. A popcorner scatters popcorn after it attacks, and the kernels knock heroes off course. The mid-boss hides among two copies of itself: only the real one casts a shadow, and after each attack they all shuffle. The final boss changes the genre after each attack: in an action film the robots hit harder, in a horror film the hall goes dark, and in a comedy the robots slip, with one more turn before they attack.',
    ],
    tips: {
      slingshot: '🎯 <b>How to play</b>\n\nPull a hero back, aim and let go. Heroes bounce off walls and pierce right through robots: the best shots hit several at once.',
      knots: '🧶 <b>Knots</b>\n\nCross the threads of two shots and a knot ties where they meet, then explodes. Cat + raccoon is a fire knot (×1.5 damage), two cats a purring knot (wider), two raccoons a trash knot (delays the robots\' attack by a turn).',
      bosses: '👾 <b>{bosses}</b>\n\nEvery room has its own boss with its own trick: webs, chain lightning, acid pools, meteors, a blizzard, the tide, an overload… Which one gave you the hardest time?',
      map: '🗺 <b>{levels} in {rooms}</b>\n\nFrom the kitchen to {to}. Three stars if you win within the par, and a won level can be replayed in challenge mode: enemies 40% tougher, but double XP and a crown on the map.',
      heroes: '🐱 <b>Heroes grow</b>\n\nEvery win gives XP: up to level 10, +4% damage per level and an ability upgrade at 5 and 10. Hammy the hamster joins after level 24: the further he rolls, the harder he hits.',
      night: '🌙 <b>Night Shift</b>\n\nEndless waves, a boss every fifth, a new room every five waves. Every Monday the week\'s top 3 get prizes, and we post their names here.',
      chest: '🎁 <b>The chest</b>\n\nThe chest on the map\'s bottom bar ripens every 6 hours: a heart, a quick start, and now and then a free Second wind. Don\'t forget to grab it!',
      invite: '📨 <b>Better together</b>\n\nInvite a friend: when they join through your link, you both get +1 heart and +1 quick start. Once your friend beats the first room, you also get a free Second wind, for every friend you bring. The friends board shows who is ahead of whom.',
      album: '🏅 <b>Robot album</b>\n\nEvery win over a robot goes into the album. 10, 50 and 200 wins make its card bronze, silver and gold, with a gift for each.',
      quests: '📋 <b>Weekly quests</b>\n\nThree new goals every week on the Daily screen: knots, bosses, 3-star wins… A bonus for each, and a free Second wind for all three.',
      streak: '🔥 <b>Login streak</b>\n\nCome back every day: the login bonus grows for seven days in a row, and every 30 days in a row brings a party hat for the whole team.',
      raids: '🚨 <b>Raids</b>\n\nNow and then robots raid one of the rooms and the bot calls for help. Repel the raid within 30 minutes for a heart and a quick start.',
    },
  },
};
// the feed alternates tips and room spotlights; img is a path under ART, or a function of the language
const shot = n => l => `${l}/${n}.jpg`;
// pictures drawn for the feed, without text, so both channels share them
const feed = n => `feed/${n}-1280x720.jpg`;
const CH_FEED = [
  { tip: 'slingshot', img: shot('1-slingshot') }, { room: 0 }, { tip: 'knots', img: shot('2-knots') }, { room: 1 },
  { tip: 'chest', img: feed('chest') }, { room: 2 }, { tip: 'map', img: shot('4-map') }, { room: 3 },
  { tip: 'invite', img: feed('invite') }, { room: 4 }, { tip: 'heroes', img: shot('5-heroes') }, { room: 5 },
  { tip: 'night', img: shot('6-night') }, { room: 6 }, { tip: 'quests', img: feed('quests') }, { room: 7 },
  { tip: 'bosses', img: shot('3-bosses') }, { room: 8 }, { tip: 'raids', img: 'raid/raid-8.jpg' }, { room: 9 },
  { tip: 'album', img: feed('album') }, { room: 10 }, { tip: 'streak', img: feed('streak') }, { room: 11 },
  { room: 12 }, { room: 13 }, { room: 14 }, { room: 15 }, { room: 16 }, { room: 17 }, { room: 18 }, { room: 19 }, { room: 20 }, { room: 21 }, { room: 22 }, { room: 23 }, { room: 24 }, { room: 25 }, { room: 26 },
];
// one-off posts at a set time (UTC, the first cron run from then on, between CH_SCHED_HOURS), each once, channels only;
// `gate` (optional) holds one back until the owner's /chan <gate> on; `video` (with its `cover`) goes out as a clip
const CH_SCHEDULED = [
  { id: 'boosters-free', at: Date.UTC(2026, 10, 8, 12), img: feed('chest') },
  { id: 'boosters-new', at: Date.UTC(2026, 10, 11, 12), img: shot('4-map') },
  { id: 'shop-boosters', at: Date.UTC(2026, 10, 15, 12), img: 'welcome-1280x720.jpg' },
  { id: 'shop-heroes', at: Date.UTC(2026, 10, 18, 12), img: shot('5-heroes') },
  // the Thanksgiving promo clip (promo/video, 1080x1920, 25 s), the afternoon the event opens (18:00 in Kyiv)
  { id: 'thanksgiving-clip', at: Date.UTC(2026, 10, 20, 16), gate: 'thanksgiving',
    video: l => ({ src: `video/pawsling-thanksgiving-${l}.mp4`, cover: `video/pawsling-thanksgiving-${l}.jpg`, width: 1080, height: 1920, duration: 25 }) },
  // holiday greetings from the channel, 18:00 Kyiv (two hours before the gifts board); `fallback` while the art is not on Pages yet
  { id: 'xmas', at: Date.UTC(2026, 11, 24, 16), img: feed('xmas'), fallback: 'invite-newyear-1280x720.jpg' },
  { id: 'newyear-greet', at: Date.UTC(2026, 11, 31, 16), img: feed('newyear-greet'), fallback: 'invite-newyear-1280x720.jpg' },
];
const CH_SCHED_HOURS = [9, 18];
const ukPl = (n, one, few, many) => n % 10 === 1 && n % 100 !== 11 ? one : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? few : many;
const ukWaves = n => n % 10 === 1 && n % 100 !== 11 ? 'хвиля' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'хвилі' : 'хвиль';
const ukPlayersGen = n => n % 10 === 1 && n % 100 !== 11 ? 'гравця' : 'гравців'; // "у 21 гравця", "у 25 гравців"
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
// the same weekly challenge as weekChallenge() in game.js, with the same fixed CHAL_ROOMS (a room opening mid-week must not
// change the week's room); both move to a new room count together, from a Monday
// (raids use ROOMS_N, which only grows once a room's raid poster is up)
const CHAL_ROOMS = 19;
function chalOf(wk) {
  const h = [...wk].reduce((a, c) => (a * 37 + c.charCodeAt(0)) % 2147483646, 11) + 1;
  let s = h; const R = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const room = 4 + Math.floor(R() * (CHAL_ROOMS - 4)), mods = ['wind', 'acid', 'meteors', 'fences', 'belts'];
  for (let i = mods.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); [mods[i], mods[j]] = [mods[j], mods[i]]; }
  return { room, mods: mods.slice(0, 2) };
}
const modList = (c, l) => c.mods.map(m => CH_TEXT[l].mods[m]).join(l === 'uk' ? ' і ' : ' and ');
function channels(env) {
  return Object.entries(CH_LANGS).map(([lang, k]) => ({ lang, chat: chatRef(env[k]) })).filter(c => c.chat);
}
// a channel or group from the config: @username (the @ may be left out) or a numeric -100… id
const chatRef = v => { const c = String(v || '').trim().replace(/^https:\/\/t\.me\//, ''); return !c || c.startsWith('@') || /^-?\d+$/.test(c) ? c : '@' + c; };
const channelUrl = chat => chat.startsWith('@') ? `https://t.me/${chat.slice(1)}` : null;
async function ensureBotName(env) {
  if (!botName) { const me = await tg(env, 'getMe', {}); botName = me.ok ? me.result.username : null; }
  return botName;
}
// a room's name: the worker's own list (raids), or the channels' own while that list does not have it yet
const roomName = (lang, i) => TEXT[lang].rooms[i] || CH_TEXT[lang].names[i];
const roomOpen = (i, ts = Date.now()) => !CH_OPEN[i] || ts >= CH_OPEN[i];
// the newest room that is open and has its texts in both channels
function newestRoom(ts = Date.now()) {
  let i = Math.min(CH_TEXT.uk.rooms.length, CH_TEXT.en.rooms.length) - 1;
  while (i > 0 && !(roomOpen(i, ts) && roomName('uk', i) && roomName('en', i))) i--;
  return i;
}
// a room's spotlight text, with "the hardest room" and "the finale" when it is the newest open room
function roomWhat(lang, i, ts) {
  const t = CH_TEXT[lang], last = i === newestRoom(ts);
  const what = last ? t.rooms[i][0].toLowerCase() + t.rooms[i].slice(1) : t.rooms[i]; // after "…: " it goes on in lower case
  return (last ? t.hardest : '') + what + (last ? t.finale(roomLevels(i)[1]) : '');
}
// bosses[i] is a name, or [mid-boss, final boss] for a room with two
function bossLine(lang, i) {
  const t = CH_TEXT[lang], b = t.bosses[i];
  return Array.isArray(b) ? t.twoBosses(b[0], CH_MID_BOSS[i], b[1], roomLevels(i)[1]) : t.boss(b);
}
function fillCounts(lang, text, ts) {
  const t = CH_TEXT[lang], i = newestRoom(ts);
  return text.replace(/\{levels\}/g, t.nLevels(roomLevels(i)[1])).replace(/\{rooms\}/g, t.nRooms(i + 1))
    .replace(/\{bosses\}/g, t.nBosses(bossCount(i))).replace(/\{to\}/g, t.to[i] || roomName(lang, i));
}
// a ranked season's run around ts: the one running or ended in the last 3 days, else the next one: { a, b, key }
function seasonRun(id, ts = Date.now()) {
  const s = SEASONS.find(x => x.id === id), y = new Date(ts).getUTCFullYear();
  let next = null;
  for (const yy of [y - 1, y, y + 1]) {
    const a = Date.UTC(yy, s.from[0], s.from[1]), b = Date.UTC(yy + (s.to[0] < s.from[0] ? 1 : 0), s.to[0], s.to[1]), run = { a, b, key: `${id}-${yy}` };
    if (ts >= a && ts < b + 3 * DAY) return run;
    if (ts < a && (!next || a < next.a)) next = run;
  }
  return next;
}
// a post: { img, caption } for a language, or null when there is nothing to say
async function channelPost(env, kind, lang, now = Date.now()) {
  const post = await channelPostRaw(env, kind, lang, now);
  if (post) post.caption = fillCounts(lang, post.caption, now);
  return post;
}
async function channelPostRaw(env, kind, lang, now) {
  const t = CH_TEXT[lang], rooms = TEXT[lang].rooms, db = env.DB;
  if (kind === 'week') {
    const last = weekKey(now - 3 * DAY), c = chalOf(weekKey(now)), parts = [t.weekHead];
    const top = await db.prepare('SELECT name, night FROM weekly WHERE week = ?1 AND night > 0 ORDER BY night DESC, at ASC LIMIT 3').bind(last).all();
    if (top.results.length) parts.push(t.night(top.results.map(r => ({ name: esc(r.name), night: r.night }))));
    const best = await db.prepare('SELECT name, turns FROM chal WHERE week = ?1 ORDER BY turns ASC, at ASC LIMIT 1').bind(last).first();
    if (best) {
      const n = await db.prepare('SELECT COUNT(*) AS n FROM chal WHERE week = ?1').bind(last).first();
      parts.push(t.chalWon(esc(best.name), best.turns, n.n));
    }
    parts.push(t.chalNew(rooms[c.room], modList(c, lang)));
    return { img: `raid/raid-${c.room}.jpg`, caption: parts.join('\n\n') };
  }
  if (kind === 'chal') {
    const wk = weekKey(now), c = chalOf(wk);
    const best = await db.prepare('SELECT name, turns FROM chal WHERE week = ?1 ORDER BY turns ASC, at ASC LIMIT 1').bind(wk).first();
    if (!best) return null;
    const n = await db.prepare('SELECT COUNT(*) AS n FROM chal WHERE week = ?1').bind(wk).first();
    return { img: `raid/raid-${c.room}.jpg`, caption: t.chalLead(rooms[c.room], modList(c, lang), esc(best.name), best.turns, n.n) };
  }
  if (kind === 'intro') return { img: 'welcome-1280x720.jpg', caption: t.intro };
  const nr = /^new(\d+)$/.exec(kind);
  if (nr) {
    const i = Number(nr[1]);
    if (!t.rooms[i] || !roomName(lang, i) || !roomOpen(i, now)) return null;
    return { img: `raid/raid-${i}.jpg`, caption: t.newRoom(i, roomName(lang, i), bossLine(lang, i), roomWhat(lang, i, now), roomLevels(i)) };
  }
  if (kind === 'group') {
    // buttons straight into the topic of the channel's language and into support (needs a public group)
    const chatUrl = await groupTopicUrl(env, lang), helpUrl = await groupTopicUrl(env, 'support');
    if (!chatUrl || !helpUrl) return null;
    return { img: feed('invite'), caption: t.group, kb: [[{ text: t.groupChat, url: chatUrl }], [{ text: t.groupSupport, url: helpUrl }]] };
  }
  const sc = CH_SCHEDULED.find(x => 'sched-' + x.id === kind);
  if (sc) {
    if (!t.sched[sc.id]) return null;
    let img = typeof sc.img === 'function' ? sc.img(lang) : sc.img;
    if (sc.fallback && !(await fetch(ART + img, { method: 'HEAD' }).catch(() => null) || {}).ok) img = sc.fallback;
    return { img, video: sc.video && sc.video(lang), caption: t.sched[sc.id] };
  }
  if (kind === 'harvest' || kind === 'harvest_result' || kind === 'gifts' || kind === 'gifts_result') {
    // the board of this year's harvest or gifts (before it starts, the owner's preview board, for /chan preview)
    const gifts = kind.startsWith('gifts'), result = kind.endsWith('_result'), mark = gifts ? '🎁' : '🎃';
    let a, b, key;
    if (gifts) ({ a, b, key } = seasonRun('newyear', now));
    else { [a, b] = harvestWindow(now); key = `thanksgiving-${new Date(now).getUTCFullYear()}`; }
    const list = await harvestRanking(db, now < a ? key + '-preview' : key, a, b);
    if (!list.length) return null;
    const who = r => `${esc(r.name)} (${r.value} ${mark})`;
    if (result) {
      const bronze = list.slice(6, 20).filter(r => r.value >= BRONZE_MIN).length;
      return { img: feed('album'), caption: t[gifts ? 'giftsResult' : 'harvestResult'](who(list[0]), list.slice(1, 6).map(who).join(', '), bronze) };
    }
    const rows = list.slice(0, CH_HARVEST_TOP).map((r, k) => `${t.medals[k] || `${k + 1}.`} ${esc(r.name)} — ${r.value} ${mark}`).join('\n');
    return { img: gifts ? 'invite-newyear-1280x720.jpg' : feed('invite'), caption: t[gifts ? 'gifts' : 'harvest'](rows, list.length) };
  }
  const ev = CH_EVENTS.find(e => e.id === kind);
  if (ev) return { img: `raid/raid-${ev.room}.jpg`, caption: t[ev.id] };
  const end = CH_EVENTS.find(e => e.id + '_end' === kind);
  if (end) {
    const hats = await db.prepare('SELECT COUNT(*) AS n FROM event_runs WHERE ev_key = ?1 AND levels >= ?2').bind(evRunKey(end, now), EV_LEVELS).first();
    return { img: `raid/raid-${end.room}.jpg`, caption: t[kind](hats.n >= CH_EV_MIN ? hats.n : 0) };
  }
  const m = /^feed(\d+)$/.exec(kind);
  if (m) {
    const f = CH_FEED[Number(m[1]) % CH_FEED.length];
    if (f.tip) return { img: typeof f.img === 'function' ? f.img(lang) : f.img, caption: t.tips[f.tip] };
    if (!roomOpen(f.room, now) || !roomName(lang, f.room)) return null; // not open yet: this slot is skipped
    return { img: `raid/raid-${f.room}.jpg`, caption: t.room(f.room, roomName(lang, f.room), bossLine(lang, f.room), roomWhat(lang, f.room, now)) };
  }
  return null;
}
async function sendChannelPost(env, chat, lang, kind, post, thread = null, via = 'ch') {
  const src = `${via}_${lang}_${kind.replace(/\d+$/, '')}`;
  const v = post.video, media = v
    ? ['sendVideo', { video: ART + v.src, cover: ART + v.cover, width: v.width, height: v.height, duration: v.duration, supports_streaming: true }]
    : ['sendPhoto', { photo: ART + post.img + PIC_V }];
  const r = await tg(env, media[0], { chat_id: chat, ...media[1], caption: post.caption, parse_mode: 'HTML', ...(thread ? { message_thread_id: thread } : {}),
    reply_markup: { inline_keyboard: post.kb || [[{ text: CH_TEXT[lang].play, url: `https://t.me/${botName}?startapp=${src}` }]] } });
  // a new post in a channel gets the channel's own ❤ right away (anonymous there; not in the group, where it would show the bot)
  if (r.ok && !thread && channels(env).some(c => c.chat === chat))
    await tg(env, 'setMessageReaction', { chat_id: chat, message_id: r.result.message_id, reaction: [{ type: 'emoji', emoji: CH_HEART }] }).catch(() => null);
  return r;
}
const CH_HEART = '❤';
// the group's announcement is due once the channel has grown to CH_GROUP_AT subscribers (and the group has its topics)
// the newest room's announcement, once per room, when its raid poster is on Pages: at CH_HOUR, or for a room with an
// opening time (CH_OPEN) on the first run after it
async function newRoomDue(env, chat, thread, lang, ts = Date.now()) {
  const i = newestRoom(ts);
  if (i < CH_NEW_FROM || (!CH_OPEN[i] && new Date(ts).getUTCHours() !== CH_HOUR)) return null;
  const key = 'new-' + i;
  // in the group's topic each language is its own post (key-<lang>, as the loop below stores it)
  if (await env.DB.prepare('SELECT 1 AS x FROM channel_posts WHERE chat = ?1 AND key = ?2').bind(chat, thread ? `${key}-${lang}` : key).first()) return null;
  const img = await fetch(`${ART}raid/raid-${i}.jpg`, { method: 'HEAD' }).catch(() => null);
  return img && img.ok ? { key, kind: 'new' + i } : null;
}
async function groupPostDue(env, chat, ts = Date.now()) {
  if (new Date(ts).getUTCHours() !== CH_GROUP_HOUR || !await groupTopic(env, 'support')) return false;
  if (await env.DB.prepare("SELECT 1 AS x FROM channel_posts WHERE chat = ?1 AND key = 'group'").bind(chat).first()) return false;
  const n = await tg(env, 'getChatMemberCount', { chat_id: chat });
  return n.ok && n.result >= CH_GROUP_AT;
}
// an event's run is keyed by the year it started (New Year runs over the change of year), as evKey() in game.js
function evRunKey(e, ts = Date.now()) {
  const md = utcDay(ts).slice(5), y = new Date(ts).getUTCFullYear();
  return `${e.id}-${e.from > e.to && md <= e.to ? y - 1 : y}`;
}
// the event running on this day, with the key of this year's run; ending: today is CH_EV_END days before its last day
function eventToday(ts = Date.now()) {
  const md = utcDay(ts).slice(5);
  for (const e of CH_EVENTS) {
    const inside = e.from <= e.to ? md >= e.from && md <= e.to : md >= e.from || md <= e.to;
    if (inside) return { id: e.id, key: evRunKey(e, ts), ending: utcDay(ts + CH_EV_END * DAY).slice(5) === e.to };
  }
  return null;
}
// what is due this hour: [{ key, kind }], key being unique per slot
async function channelDue(db, chat, ts = Date.now()) {
  const d = new Date(ts), h = d.getUTCHours(), wd = d.getUTCDay(), day = utcDay(ts), due = [];
  if (wd === 1 && h === CH_WEEK_HOUR) due.push({ key: 'week-' + weekKey(ts), kind: 'week' });
  if (wd === 5 && h === CH_HOUR) due.push({ key: 'chal-' + weekKey(ts), kind: 'chal' });
  const ev = eventToday(ts);
  if (ev && h >= CH_WEEK_HOUR && h <= CH_HOUR) due.push({ key: 'ev-' + ev.key, kind: ev.id });
  // from 15:00 on, so a missed cron hour still posts it that day
  if (ev && ev.ending && h >= CH_HOUR) due.push({ key: 'evend-' + ev.key, kind: ev.id + '_end' });
  // scheduled posts: one a day at most, the earliest that is due, posted yet and not held back by its switch
  if (h >= CH_SCHED_HOURS[0] && h <= CH_SCHED_HOURS[1] && !await db.prepare("SELECT 1 AS x FROM channel_posts WHERE chat = ?1 AND key LIKE 'sched-%' AND at >= ?2").bind(chat, Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000)).first())
    for (const sc of CH_SCHEDULED) {
      if (ts < sc.at || await db.prepare('SELECT 1 AS x FROM channel_posts WHERE chat = ?1 AND key = ?2').bind(chat, 'sched-' + sc.id).first() || !await gateOpen(db, 'sched-' + sc.id, ts)) continue;
      due.push({ key: 'sched-' + sc.id, kind: 'sched-' + sc.id });
      break;
    }
  if (ev && ev.id === 'thanksgiving' && h === CH_HARVEST_HOUR) due.push({ key: 'harvest-' + day, kind: 'harvest' });
  // the winners, the morning after the harvest ends, once the wreaths have been given out
  const [, hEnd] = harvestWindow(ts), hKey = `thanksgiving-${new Date(ts).getUTCFullYear()}`;
  if (ts >= hEnd && ts < hEnd + DAY && h >= CH_WEEK_HOUR && await db.prepare('SELECT 1 AS x FROM harvest_awards WHERE ev = ?1').bind(hKey).first())
    due.push({ key: 'harvest-result-' + hKey, kind: 'harvest_result' });
  // New Year: the gifts board every evening, and the winners the morning after it ends, once the prizes are given out
  if (ev && ev.id === 'newyear' && h === CH_HARVEST_HOUR) due.push({ key: 'gifts-' + day, kind: 'gifts' });
  const ny = seasonRun('newyear', ts);
  if (ny && ts >= ny.b && ts < ny.b + DAY && h >= CH_WEEK_HOUR && await db.prepare('SELECT 1 AS x FROM harvest_awards WHERE ev = ?1').bind(ny.key).first())
    due.push({ key: 'gifts-result-' + ny.key, kind: 'gifts_result' });
  if (CH_FEED_DAYS.includes(wd) && h === CH_HOUR) {
    const n = await db.prepare("SELECT COUNT(*) AS n FROM channel_posts WHERE chat = ?1 AND key LIKE 'feed-%'").bind(chat).first();
    due.push({ key: 'feed-' + day, kind: 'feed' + n.n });
  }
  return due;
}
async function sendChannelPosts(env) {
  const list = channels(env);
  if (!list.length && !groupChat(env)) return;
  const db = env.DB;
  await ensureTables(db);
  await ensureBotName(env);
  const now = Math.floor(Date.now() / 1000), targets = [];
  // a channel goes live with its welcome post (/chan intro), so nothing lands in it before that
  for (const c of list) if (await db.prepare("SELECT 1 AS x FROM channel_posts WHERE chat = ?1 AND key LIKE 'intro-%'").bind(c.chat).first()) targets.push(c);
  // the group's Events topic (live once /chan group made it) gets the week's results and events, in both languages
  const ev = await groupTopic(env, 'events');
  if (ev) for (const lang of Object.keys(CH_LANGS)) targets.push({ lang, chat: ev.chat, thread: ev.thread, via: 'grp', only: k => k === 'week' || k === 'harvest_result' || k === 'gifts_result' || /^new\d+$/.test(k) || CH_EVENTS.some(e => k === e.id || k === e.id + '_end') });
  for (const { lang, chat, thread, via, only } of targets) {
    const due = await channelDue(db, chat);
    if (!thread && await groupPostDue(env, chat)) due.push({ key: 'group', kind: 'group' });
    const room = await newRoomDue(env, chat, thread, lang);
    if (room) due.push(room);
    for (let { key, kind } of due) {
      if (only && !only(kind)) continue;
      if (!await gateOpen(db, kind)) continue; // a gated event waits for the owner's go
      if (thread) key += '-' + lang;
      // claim the slot first; give it back if the post could not go out
      const claim = await db.prepare('INSERT OR IGNORE INTO channel_posts (chat, key, at) VALUES (?1, ?2, ?3)').bind(chat, key, now).run();
      if (claim.meta.changes === 0) continue;
      let r;
      try {
        const post = await channelPost(env, kind, lang);
        if (!post) continue; // nothing to say (no challenge results yet): the slot stays used
        r = await sendChannelPost(env, chat, lang, kind, post, thread, via);
      } catch (e) { r = { ok: false, description: String(e) }; }
      if (r.ok) await db.prepare('UPDATE channel_posts SET msg_id = ?3 WHERE chat = ?1 AND key = ?2').bind(chat, key, r.result.message_id).run();
      else {
        await db.prepare('DELETE FROM channel_posts WHERE chat = ?1 AND key = ?2').bind(chat, key).run();
        await notifyAdmin(env, `⚠️ Канал ${chat}: не вдалося опублікувати ${key}: ${r.description || ''}`);
      }
    }
  }
}
// ---------- community group: a forum with topics ----------
// COMMUNITY_GROUP (var): the group's @username (or -100… id). The owner turns Topics on in the group settings and
// makes the bot an admin with "Manage topics"; /chan group then creates the topics below with a first message
// in each, closes Events (only admins and the bot write there; reactions stay) and hides General.
const GROUP_TOPICS = [
  { key: 'uk', name: '🇺🇦 UA', color: 16766590 }, { key: 'en', name: '🇬🇧 EN', color: 7322096 },
  { key: 'support', name: '🛠 Technical Support', color: 16478047 }, { key: 'events', name: '📣 Events', color: 13338331, closed: true },
];
const GROUP_HELLO = {
  uk: '🇺🇦 Тут спілкуємося українською: питання, поради, рекорди й скріншоти. Будьмо чемними 🐾',
  en: '🇬🇧 English chat: questions, tips, records and screenshots. Be kind 🐾',
  support: '🛠 Щось не працює? Напиши тут: що сталося, на якому рівні, телефон чи комп\'ютер. Скріншот дуже допоможе.\n\nSomething broken? Tell us here: what happened, which level, phone or computer. A screenshot helps a lot.',
  events: '📣 Події, підсумки тижня й анонси. Писати тут можуть лише адміни, а обговорити все можна в гілках UA та EN.\n\nEvents, weekly results and news. Only admins post here; talk about it in the UA and EN topics.',
};
const groupChat = env => chatRef(env.COMMUNITY_GROUP);
async function groupTopic(env, key) {
  const chat = groupChat(env);
  if (!chat) return null;
  const row = await env.DB.prepare('SELECT thread_id FROM group_topics WHERE chat = ?1 AND key = ?2').bind(chat, key).first();
  return row ? { chat, thread: row.thread_id } : null;
}
// a link straight into a topic (needs a public group)
async function groupTopicUrl(env, key) {
  const t = await groupTopic(env, key), base = t && channelUrl(t.chat);
  return base ? `${base}/${t.thread}` : null;
}
async function groupSetup(env) {
  const db = env.DB, chat = groupChat(env), out = [`💬 Група ${chat}`];
  const info = await tg(env, 'getChat', { chat_id: chat });
  if (!info.ok) return `⚠️ Група ${chat}: ${info.description || 'недоступна'} (бот доданий у групу адміном?)`;
  if (!info.result.is_forum) return `⚠️ У групі ${chat} не ввімкнені гілки: Налаштування групи → Topics / Гілки. Потім /chan group ще раз.`;
  for (const t of GROUP_TOPICS) {
    if (await groupTopic(env, t.key)) { out.push(`${t.name}: вже є`); continue; }
    const r = await tg(env, 'createForumTopic', { chat_id: chat, name: t.name, icon_color: t.color });
    if (!r.ok) { out.push(`${t.name}: ⚠️ ${r.description || 'помилка'} (бот має право «Керувати гілками»?)`); continue; }
    const thread = r.result.message_thread_id;
    await db.prepare('INSERT OR REPLACE INTO group_topics (chat, key, thread_id) VALUES (?1, ?2, ?3)').bind(chat, t.key, thread).run();
    await tg(env, 'sendMessage', { chat_id: chat, message_thread_id: thread, text: GROUP_HELLO[t.key] });
    const c = t.closed ? await tg(env, 'closeForumTopic', { chat_id: chat, message_thread_id: thread }) : null;
    out.push(`${t.name}: ✅ створено${c ? (c.ok ? ', закрито для учасників' : ` ⚠️ не вдалося закрити: ${c.description || ''}`) : ''}`);
  }
  const h = await tg(env, 'hideGeneralForumTopic', { chat_id: chat });
  out.push(h.ok ? 'General: сховано' : `General: ${h.description || 'не сховано'}`);
  out.push('\nЯкщо видалиш гілку руками, /chan group reset забуде збережені гілки, і /chan group створить їх знову.');
  return out.join('\n');
}
// the owner's /chan: status and arrivals; /chan preview: every kind of post sent to the owner;
// /chan intro: the welcome post, posted and pinned in every channel; /chan post <week|chal|feed|halloween|newyear|halloween_end|newyear_end>: post now
async function channelCommand(env, m) {
  const db = env.DB, list = channels(env), arg = m.text.trim().split(/\s+/).slice(1), say = s => tg(env, 'sendMessage', { chat_id: m.chat.id, text: s });
  await ensureTables(db);
  await ensureBotName(env);
  if (arg[0] && GATED_KINDS[arg[0]] === arg[0]) {
    // /chan thanksgiving|newyear|boosters on|off: let the event's posts go out (or stop them)
    const key = gateKey(arg[0]);
    if (arg[1] === 'on') await db.prepare("INSERT OR IGNORE INTO channel_posts (chat, key, at) VALUES ('*', ?1, ?2)").bind(key, Math.floor(Date.now() / 1000)).run();
    else if (arg[1] === 'off') await db.prepare("DELETE FROM channel_posts WHERE chat = '*' AND key = ?1").bind(key).run();
    const on = await gateOpen(db, arg[0]);
    return say(`${arg[0]}: ${on ? '✅ пости увімкнені' : '⏸ пости вимкнені'} (${key}). /chan ${arg[0]} on | off`);
  }
  if (arg[0] === 'group') {
    if (!groupChat(env)) return say('Група не налаштована: додай COMMUNITY_GROUP у wrangler.toml ([vars]) і зроби деплой.');
    if (arg[1] === 'reset') { await db.prepare('DELETE FROM group_topics WHERE chat = ?1').bind(groupChat(env)).run(); return say('Збережені гілки забуто. /chan group створить нові.'); }
    return say(await groupSetup(env));
  }
  if (!list.length && !groupChat(env)) return say('Канали не налаштовані: додай CHANNEL_UK і CHANNEL_EN (і COMMUNITY_GROUP для групи) у wrangler.toml ([vars]) і зроби деплой.');
  if (arg[0] === 'preview') {
    for (const { lang } of list) {
      const n = await db.prepare("SELECT COUNT(*) AS n FROM channel_posts WHERE chat = ?1 AND key LIKE 'feed-%'").bind(list.find(c => c.lang === lang).chat).first();
      for (const kind of ['intro', 'week', 'chal', 'feed' + n.n, 'halloween', 'halloween_end', 'group', 'new' + newestRoom(), 'thanksgiving', 'thanksgiving_end', 'harvest', 'harvest_result', 'newyear', 'newyear_end', 'gifts', 'gifts_result', ...CH_SCHEDULED.map(x => 'sched-' + x.id)]) {
        const post = await channelPost(env, kind, lang);
        if (!post) { await say(`${lang} · ${kind}: зараз нема що публікувати`); continue; }
        const r = await sendChannelPost(env, m.chat.id, lang, kind, post);
        if (!r.ok) await say(`${lang} · ${kind}: ${r.description || 'помилка'}`);
      }
    }
    return;
  }
  if (arg[0] === 'intro' || arg[0] === 'post') {
    const kind = arg[0] === 'intro' ? 'intro' : arg[1];
    if (!['intro', 'week', 'chal', 'feed', 'halloween', 'newyear', 'halloween_end', 'newyear_end', 'group', 'new', 'thanksgiving', 'thanksgiving_end', 'harvest', 'harvest_result', 'gifts', 'gifts_result'].includes(kind) && !CH_SCHEDULED.some(x => 'sched-' + x.id === kind)) return say('Що саме? /chan post thanksgiving | harvest | harvest_result | new | group | week | chal | feed | halloween | newyear | halloween_end | newyear_end');
    const out = [];
    for (const { lang, chat } of list) {
      let k = kind, key = null;
      if (kind === 'feed') {
        const n = await db.prepare("SELECT COUNT(*) AS n FROM channel_posts WHERE chat = ?1 AND key LIKE 'feed-%'").bind(chat).first();
        k = 'feed' + n.n; key = `feed-manual-${Date.now()}`; // counts as a feed post, so the rotation moves on
      }
      if (kind === 'intro') key = `intro-${Date.now()}`; // the channel is live from now on
      if (kind === 'group') key = 'group'; // posted by hand: the automatic one is then skipped
      if (kind.startsWith('sched-')) key = kind; // so is a scheduled one
      if (kind === 'new') { k = 'new' + newestRoom(); key = 'new-' + newestRoom(); } // the newest room, by hand
      const post = await channelPost(env, k, lang);
      if (!post) { out.push(`${chat}: нема що публікувати`); continue; }
      const r = await sendChannelPost(env, chat, lang, k, post);
      if (r.ok && key) await db.prepare('INSERT OR IGNORE INTO channel_posts (chat, key, at, msg_id) VALUES (?1, ?2, ?3, ?4)').bind(chat, key, Math.floor(Date.now() / 1000), r.result.message_id).run();
      if (r.ok && kind === 'intro') await tg(env, 'pinChatMessage', { chat_id: chat, message_id: r.result.message_id, disable_notification: true });
      out.push(`${chat}: ${r.ok ? '✅' : '⚠️ ' + (r.description || '')}`);
    }
    return say(out.join('\n'));
  }
  const me = await tg(env, 'getMe', {}), lines = ['📣 Канали'];
  for (const { lang, chat } of list) {
    const cm = me.ok ? await tg(env, 'getChatMember', { chat_id: chat, user_id: me.result.id }) : { ok: false };
    const can = cm.ok && (cm.result.status === 'creator' || (cm.result.status === 'administrator' && cm.result.can_post_messages !== false));
    const subs = await tg(env, 'getChatMemberCount', { chat_id: chat });
    const posts = await db.prepare('SELECT COUNT(*) AS n, MAX(at) AS last FROM channel_posts WHERE chat = ?1 AND msg_id IS NOT NULL').bind(chat).first();
    lines.push(`\n${chat} (${lang}): ${can ? '✅ бот може публікувати' : '⚠️ бот не адмін або не може публікувати'}` +
      `\nпідписників: ${subs.ok ? subs.result : '?'} · постів: ${posts.n}${posts.last ? ` · останній ${new Date(posts.last * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`);
  }
  const gchat = groupChat(env);
  if (gchat) {
    const gi = await tg(env, 'getChat', { chat_id: gchat }), cm = me.ok ? await tg(env, 'getChatMember', { chat_id: gchat, user_id: me.result.id }) : { ok: false };
    const n = await tg(env, 'getChatMemberCount', { chat_id: gchat });
    const topics = (await db.prepare('SELECT key FROM group_topics WHERE chat = ?1').bind(gchat).all()).results.map(r => r.key);
    const canTopics = cm.ok && (cm.result.status === 'creator' || (cm.result.status === 'administrator' && cm.result.can_manage_topics));
    lines.push(`\n💬 ${gchat}: ${!gi.ok ? '⚠️ недоступна' : gi.result.is_forum ? 'гілки ввімкнені' : '⚠️ гілки вимкнені'} · ${canTopics ? '✅ бот керує гілками' : '⚠️ бот без права «Керувати гілками»'}` +
      `\nучасників: ${n.ok ? n.result : '?'} · гілки: ${topics.length ? topics.join(', ') : 'ще не створені (/chan group)'}`);
  }
  lines.push(`\n🦃 День подяки: ${await gateOpen(db, 'thanksgiving') ? '✅ пости увімкнені' : '⏸ пости вимкнені (/chan thanksgiving on)'}`);
  lines.push(`🎄 Новий рік: ${await gateOpen(db, 'newyear') ? '✅ пости увімкнені' : '⏸ пости вимкнені (/chan newyear on)'}`);
  lines.push(`🛡 Броня й Годинник: ${await gateOpen(db, 'boosters') ? '✅ пости увімкнені' : '⏸ пости вимкнені (/chan boosters on)'}`);
  // new players by where they came from
  const day = Math.floor(Date.now() / 1000) - 86400;
  const rows = await db.prepare(`SELECT src, COUNT(*) AS n, SUM(at > ?1) AS d1, SUM(at > ?2) AS d7 FROM sources
    GROUP BY src ORDER BY n DESC LIMIT 15`).bind(day, day - 6 * 86400).all();
  lines.push('\nНові гравці за джерелом (доба / 7 днів / усього):');
  lines.push(rows.results.length ? rows.results.map(r => `${r.src}: ${r.d1} / ${r.d7} / ${r.n}`).join('\n') : 'поки нікого');
  lines.push('\n/chan preview — усі види постів мені\n/chan intro — привітальний пост у канали і закріпити\n/chan post new|group|week|chal|feed|halloween|newyear|halloween_end|newyear_end — опублікувати зараз\n/chan group — створити гілки в групі\n/chan thanksgiving on|off — увімкнути пости Дня подяки\n/chan newyear on|off — увімкнути пости Нового року\n/chan boosters on|off — пости про Броню й Годинник');
  return say(lines.join('\n'));
}

async function board(db, col, id) {
  // `col` is one of two fixed names checked by the caller, never user text
  const top = await db.prepare(
    `SELECT id, name, ${col} AS value FROM players WHERE ${col} > 0 ORDER BY ${col} DESC, ${col}_at ASC LIMIT ${TOP}`,
  ).all();
  const me = await db.prepare(`SELECT ${col} AS value, ${col}_at AS at FROM players WHERE id = ?1`).bind(id).first();
  let mine = null;
  if (me && me.value > 0) {
    const ahead = await db.prepare(
      `SELECT COUNT(*) AS n FROM players WHERE ${col} > ?1 OR (${col} = ?1 AND ${col}_at < ?2)`,
    ).bind(me.value, me.at).first();
    mine = { rank: ahead.n + 1, value: me.value };
  }
  return {
    board: col,
    top: await (async () => { const champ = await champions(db); return top.results.map((r, i) => ({ rank: i + 1, name: r.name, value: r.value, me: r.id === id, champ: champ.has(r.id) })); })(),
    me: mine,
  };
}

// ---------- Telegram initData check (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) ----------
const enc = new TextEncoder();
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
function sameString(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function verify(initData, token) {
  if (typeof initData !== 'string' || !initData || !token) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac('WebAppData', token);
  if (!sameString(hex(await hmac(secret, check)), hash)) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date'));
  if (!(age >= -60 && age < MAX_AGE)) return null;
  try { const u = JSON.parse(p.get('user')); u.start = p.get('start_param') || ''; return u; } catch { return null; }
}
