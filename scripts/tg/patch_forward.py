#!/usr/bin/env python3
"""Пересылка сообщений (в том числе в несколько чатов) для /tg/.

Web K вызывает messages.forwardMessages по разу на каждый выбранный чат; в адаптере
воркера такого метода не было → MOCK_UNSUPPORTED. Формат запроса MAX — как в Komet
(MessagesModule.forwardMessage): opcode 64, message.link = {type:'FORWARD', chatId, messageId}.

Воркеров два: основной (запускается как Worker, там пересылка уже есть) и резервный in-process
(index.worker-*.js, подгружается при noWorker; он старше и без пересылки). Скрипт добавляет
пересылку только туда, где её нет, и чинит в резервном воркере обращения к несуществующим
именам Od/jd/Vd (в нём они называются lc/fc/xc). Имена минифицированных функций берутся
регуляркой из обработчика messages.sendMessage. Повторный запуск ничего не меняет.
"""
import glob, os, re, sys

TG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "static", "tg")
MARK = "/* ==== пересылка: messages.forwardMessages"
ANCHOR = "async function __mxSendMediaE2E(e){"

TEMPLATE = r'''/* ==== пересылка: messages.forwardMessages → op 64 (link FORWARD, формат Komet); в несколько чатов Web K зовёт метод по разу на чат.
   Та же логика, что в основном воркере: по порядку, ошибка при сбое на первом сообщении, частичный успех — без ошибки ==== */
__mxM["messages.forwardMessages"]=async function(e){
  await __mxSync();
  var m="messages.forwardMessages",sk=@UC@(e.from_peer),dk=@UC@(e.to_peer),scid=__mx.keyChat[sk],dcid=__mx.keyChat[dk];
  if(scid==null||dcid==null)throw{code:400,type:"PEER_ID_INVALID",handled:!0,method:m};
  var ids=(e.id||[]).map(function(tg,i){return{tg:tg,rid:(e.random_id||[])[i],mid:__mx.maxIdOf[tg]}}).filter(function(x){return x.mid!=null});
  if(!ids.length)throw{code:400,type:"MESSAGE_ID_INVALID",handled:!0,method:m};
  ids.sort(function(a,b){return a.tg-b.tg});
  if(!@FC@[dk])@FC@[dk]=[];
  var ups=[],n=0,idOut=function(v){var s=String(v),k=Number(s);return Math.abs(k)>9007199254740991?s:k};
  for(var i=0;i<ids.length;i++){
    var x=ids[i],p;
    try{p=await __mxCall(64,{chatId:dcid,message:{isLive:!1,detectShare:!1,elements:[],attaches:[],cid:-(Date.now()+i),link:{type:"FORWARD",chatId:scid,messageId:idOut(x.mid)}},notify:!e.pFlags||!e.pFlags.silent})}
    catch(er){__mxLog("forward failed",er&&er.message||er);if(!ups.length)throw{code:400,type:"CHAT_FORWARDS_RESTRICTED",handled:!0,method:m};break}
    var mm=p&&(p.message||p),made=mm&&mm.id!=null?__mxAddMsgs(dk,[mm]):[];
    made.forEach(function(o){if(x.rid!=null)ups.push({_:"updateMessageID",id:o.id,random_id:x.rid});ups.push({_:"updateNewMessage",message:o,pts:++@NC@,pts_count:1});n++})}
  __mxLog("forward ok",sk,"→",dk,"сообщений",n);
  return{_:"updates",updates:ups,users:[],chats:[],date:@EC@(),seq:0}};
'''

def names(s):
    m = re.search(r'"messages\.sendMessage":e=>\{let t=(\w+)\(e\.peer\),n=(\w+)\(t,!0,e\.message,0,(?:\w+|\d+),\{entities:e\.entities\}\);return __mxSend\(t,e,n\),\{_:`updates`,updates:\[\{_:`updateMessageID`,id:n\.id,random_id:e\.random_id\},\{_:`updateNewMessage`,message:n,pts:\+\+(\w+),pts_count:1\}\],users:\[\],chats:\[\],date:(\w+)\(\)', s)
    if not m: raise SystemExit("не нашёл обработчик messages.sendMessage")
    uc, q, nc, ec = m.groups()
    xc = re.search(r'try\{(\w+)\(\{_:"updateEditMessage"', s).group(1)
    fc = re.search(r'var l=(\w+)\[key\]', s).group(1)
    dc = re.search(r'peer_id:(\w+)\(e\)', s).group(1)
    return dict(UC=uc, Q=q, NC=nc, EC=ec, XC=xc, FC=fc, DC=dc)

ALIAS_MARK = "/* ==== алиасы имён основного воркера"

def patch(path):
    s = open(path, encoding="utf-8").read()
    done = []
    if '__mxM["messages.forwardMessages"]' not in s:
        if s.count(ANCHOR) != 1: raise SystemExit(f"{path}: якорь не найден")
        n = names(s); code = TEMPLATE
        for k, v in n.items(): code = code.replace(f"@{k}@", v)
        s = s.replace(ANCHOR, code + ANCHOR, 1); done.append("пересылка")
    # резервный воркер ссылается на Od/jd/Vd, которых в нём нет (в основном: Od — список чатов, jd — сообщения, Vd — апдейт)
    if re.search(r"(?<![\w$.])Od\.find\(", s) and not re.search(r"[,;{ ]Od=", s) and ALIAS_MARK not in s:
        n = names(s)
        chats = re.search(r"(\w+)\.length=0;(\w+)\.length=0;(\w+)\.length=0;(\w+)\.clear\(\)", s)  # users, chats, gc, hc
        if not chats: raise SystemExit(f"{path}: не нашёл список чатов для алиаса Od")
        alias = f"{ALIAS_MARK}: Od — список чатов, jd — сообщения по ключам, Vd — отправка апдейта ==== */\nvar Od={chats.group(2)},jd={n['FC']},Vd={n['XC']};\n"
        s = s.replace(ANCHOR, alias + ANCHOR, 1); done.append("алиасы Od/jd/Vd")
    if not done: return "изменений не нужно"
    open(path, "w", encoding="utf-8").write(s)
    return "добавлено: " + ", ".join(done)

if __name__ == "__main__":
    files = sorted(glob.glob(os.path.join(TG, "index.worker-*.js")))
    for f in files: print(os.path.basename(f), "—", patch(f))
