"use strict";

// 在本机把 PDF 简历读成文字，不联网。由 sidepanel.html 载入，pdf.js 用到时才加载。
const MAX_PDF_BYTES = 30 * 1024 * 1024;

// PDF 里的汉字常被存成长得一样的「部首」字符（⼩ U+2F29、⻚ U+2EDA），换回正常汉字
const RADICALS_FROM = "⺁⺂⺃⺄⺅⺆⺇⺈⺉⺊⺋⺌⺍⺎⺏⺐⺑⺒⺓⺔⺕⺖⺗⺘⺙⺛⺜⺝⺞⺟⺠⺡⺢⺣⺤⺥⺦⺧⺨⺩⺪⺫⺬⺭⺮⺯⺰⺱⺲⺳⺴⺵⺶⺷⺸⺹⺺⺻⺼⺽⺾⺿⻀⻁⻂⻃⻄⻅⻆⻇⻈⻉⻊⻋⻌⻍⻎⻏⻐⻑⻒⻓⻔⻕⻖⻗⻘⻙⻚⻛⻜⻝⻞⻟⻠⻡⻢⻣⻤⻥⻦⻧⻨⻩⻪⻫⻬⻭⻮⻯⻰⻱⻲⻳⼀⼁⼂⼃⼄⼅⼆⼇⼈⼉⼊⼋⼌⼍⼎⼏⼐⼑⼒⼓⼔⼕⼖⼗⼘⼙⼚⼛⼜⼝⼞⼟⼠⼡⼢⼣⼤⼥⼦⼧⼨⼩⼪⼫⼬⼭⼮⼯⼰⼱⼲⼳⼴⼵⼶⼷⼸⼹⼺⼻⼼⼽⼾⼿⽀⽁⽂⽃⽄⽅⽆⽇⽈⽉⽊⽋⽌⽍⽎⽏⽐⽑⽒⽓⽔⽕⽖⽗⽘⽙⽚⽛⽜⽝⽞⽟⽠⽡⽢⽣⽤⽥⽦⽧⽨⽩⽪⽫⽬⽭⽮⽯⽰⽱⽲⽳⽴⽵⽶⽷⽸⽹⽺⽻⽼⽽⽾⽿⾀⾁⾂⾃⾄⾅⾆⾇⾈⾉⾊⾋⾌⾍⾎⾏⾐⾑⾒⾓⾔⾕⾖⾗⾘⾙⾚⾛⾜⾝⾞⾟⾠⾡⾢⾣⾤⾥⾦⾧⾨⾩⾪⾫⾬⾭⾮⾯⾰⾱⾲⾳⾴⾵⾶⾷⾸⾹⾺⾻⾼⾽⾾⾿⿀⿁⿂⿃⿄⿅⿆⿇⿈⿉⿊⿋⿌⿍⿎⿏⿐⿑⿒⿓⿔⿕";
const RADICALS_TO = "厂乛乚乙亻冂𠘨刀刂卜㔾小小兀尣尢𡯂巳幺彑𫜹忄心扌攵旡日月歺母民氵氺灬爫爫丬牛犭王𤴔目示礻𥫗糹纟罓罒㓁冗𦉫羊𦍌𦍋耂肀聿肉𦥑艹艹艹虎衤覀西见角𧢲讠贝𧾷车辶辶辶邑钅長镸长门𨸏阝雨青韦页风飞食𩙿飠饣𩠐马骨鬼鱼鸟卤麦黄黾斉齐歯齿竜龙龜亀龟一丨丶丿乙亅二亠人儿入八冂冖冫几凵刀力勹匕匚匸十卜卩厂厶又口囗土士夂夊夕大女子宀寸小尢尸屮山巛工己巾干幺广廴廾弋弓彐彡彳心戈戶手支攴文斗斤方无日曰月木欠止歹殳毋比毛氏气水火爪父爻爿片牙牛犬玄玉瓜瓦甘生用田疋疒癶白皮皿目矛矢石示禸禾穴立竹米糸缶网羊羽老而耒耳聿肉臣自至臼舌舛舟艮色艸虍虫血行衣襾見角言谷豆豕豸貝赤走足身車辛辰辵邑酉釆里金長門阜隶隹雨靑非面革韋韭音頁風飛食首香馬骨高髟鬥鬯鬲鬼魚鳥鹵鹿麥麻黃黍黑黹黽鼎鼓鼠鼻齊齒龍龜龠";
const RADICAL_MAP = new Map(Array.from(RADICALS_FROM).map((char, index) => [char, Array.from(RADICALS_TO)[index]]));

// 打分用不到、又最敏感的几样：手机号、邮箱、身份证号，连同前面的「电话：」一起去掉。
// 都不跨行，手机号里的分隔符前后要一致，免得把「180 2019-2021」这种数字加年份当成号码
const LABEL = /(?:(?:手机号码?|手机|联系电话|联系方式|电话|电子邮箱|电子邮件|邮箱|身份证号码?|身份证|(?<![a-z])(?:Tel|Phone|Mobile|E-?mail))[ \t\u00a0]*[:：]?[ \t\u00a0]*)?/;
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@(?:[\w-]{1,63}\.){1,5}[a-z]{2,}/;
const ID_CARD = /(?<!\d)\d{17}[\dx](?!\d)/;
const PHONE = /(?<!\d)(?:\+?86[- \t\u00a0]?)?1[3-9]\d(?<sep>[- \t\u00a0.－–—]?)\d{4}\k<sep>\d{4}(?!\d)/;
const CONTACT = new RegExp(`${LABEL.source}(?:${EMAIL.source}|${ID_CARD.source}|${PHONE.source})`, "gi");

function cleanResumeText(raw) {
  let removed = 0;
  const text = String(raw || "")
    .replace(/[\u2e80-\u2fdf]/g, (char) => RADICAL_MAP.get(char) || char)
    .normalize("NFC")
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(CONTACT, () => { removed += 1; return ""; })
    .split("\n").map((line) => line.trim()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, removed };
}

// 返回 { text, removed, badPages }；读不了时抛出的 message 可以直接给用户看
async function readResumePdf(file) {
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") throw new Error("只支持 PDF，Word 简历请先另存为 PDF");
  if (file.size > MAX_PDF_BYTES) throw new Error("文件超过 30 MB，太大了");
  const base = new URL("vendor/pdfjs/", document.baseURI).href;
  const pdfjs = await import(`${base}pdf.min.mjs`);
  pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`;
  const task = pdfjs.getDocument({ data: await file.arrayBuffer(), cMapUrl: `${base}cmaps/`, cMapPacked: true, verbosity: 0 });
  try {
    const doc = await task.promise.catch((error) => {
      if (error?.name === "PasswordException") throw new Error("这个 PDF 设置了密码，先去掉密码再导入");
      if (["InvalidPDFException", "FormatError"].includes(error?.name)) throw new Error("读不了这个 PDF，文件可能已损坏");
      throw new Error(`读不了这个 PDF：${error?.message || error}`);
    });
    const pages = [];
    let badPages = 0;
    for (let number = 1; number <= doc.numPages; number += 1) {
      try {
        const page = await doc.getPage(number);
        const { items } = await page.getTextContent();
        pages.push(items.map((item) => (item.str || "") + (item.hasEOL ? "\n" : "")).join(""));
      } catch {
        badPages += 1; // 个别页读不出来时，其他页照样用
      }
    }
    const result = cleanResumeText(pages.join("\n\n"));
    if (!result.text) throw new Error(badPages ? "读不了这个 PDF，文件可能已损坏" : "没有读到文字，可能是扫描件或图片，请直接粘贴文字");
    return { ...result, badPages };
  } finally {
    await task.destroy();
  }
}

if (typeof module !== "undefined") module.exports = { cleanResumeText };
