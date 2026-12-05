#!/usr/bin/env python3
"""Действия над чатами для /tg/, которых не было в адаптере воркера (вызов = MOCK_UNSUPPORTED = ошибка в интерфейсе):
  messages.deleteHistory      очистка истории (op 54) / удаление диалога (op 52) / выход из группы (op 58)
  messages.deleteChatUser     выход из группы (op 58) или удаление участника (op 77, remove — формат не подтверждён)
  messages.addChatUser        добавить участника (op 77, operation add — как Komet addMembers)
  messages.editChatTitle, channels.editTitle   переименование (op 55, theme — как в старом интерфейсе и Komet)
  channels.joinChannel, channels.leaveChannel  вход (op 57 {chatId}) / выход (op 58)
  messages.sendMultiMedia     альбом: элементы уходят по очереди через messages.sendMedia (в MAX без склейки в один альбом)
  messages.saveDraft          черновик хранится в самом Web K; в MAX не отправляется (формат op 176 неизвестен) — просто true
  messages.getReplies         комментарии/треды в MAX нет — пустой ответ вместо ошибки
Повторный запуск ничего не меняет. Имена минифицированных функций берутся из кода, как в patch_forward.py."""
import glob, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from patch_forward import names, TG, ANCHOR

MARK = "/* ==== действия над чатами:"
T = r'''/* ==== действия над чатами: очистка/удаление/выход/вход/участники/название/альбомы (op 54/52/58/57/77/55) ==== */
function __mxActKey(p){if(!p)return null;return p._==="inputPeerUser"?"u"+p.user_id:(p.chat_id!=null?"c"+p.chat_id:(p.channel_id!=null?"c"+p.channel_id:(p.channel&&p.channel.channel_id!=null?"c"+p.channel.channel_id:null)))}
function __mxActErr(m,t){return{code:400,type:t,handled:!0,method:m}}
async function __mxActChat(m,key){await __mxSync();var cid=key&&__mx.keyChat[key];if(cid==null)throw __mxActErr(m,"PEER_ID_INVALID");return cid}
function __mxActDrop(key){try{var i=@GC@.indexOf(key);if(i>=0)@GC@.splice(i,1)}catch(x){}}
function __mxActUpd(list){return{_:"updates",updates:list||[],users:[],chats:[],date:@EC@(),seq:0}}
async function __mxActCall(m,op,pl){try{return await __mxCall(op,pl)}catch(er){__mxLog(m,"failed",er&&er.message||er);throw __mxActErr(m,"CHAT_ADMIN_REQUIRED")}}
__mxM["messages.deleteHistory"]=async function(e){
  var m="messages.deleteHistory",key=__mxActKey(e.peer),cid=await __mxActChat(m,key);
  if(e.just_clear||key[0]==="u"){await __mxActCall(m,e.just_clear?54:52,{chatId:cid,lastEventTime:Date.now(),forAll:!!e.revoke})}
  else await __mxActCall(m,58,{chatId:cid});                       /* из группы «удалить» = выйти */
  if(e.just_clear){@FC@[key]=[];@Q@(key,!0,"",0,100,{})}else{__mxActDrop(key);delete @FC@[key]}
  return{_:"messages.affectedHistory",pts:@NC@,pts_count:0,offset:0}};
__mxM["messages.deleteChatUser"]=async function(e){
  var m="messages.deleteChatUser",key="c"+e.chat_id,cid=await __mxActChat(m,key);
  if(!e.user_id||e.user_id._==="inputUserSelf"){await __mxActCall(m,58,{chatId:cid});__mxActDrop(key);return __mxActUpd()}
  var uid=Number(e.user_id.user_id);await __mxActCall(m,77,{chatId:cid,userIds:[uid===100?__mx.self:uid],operation:"remove",completeViewsCleanup:!!e.revoke_history});
  return __mxActUpd()};
__mxM["messages.addChatUser"]=async function(e){
  var m="messages.addChatUser",cid=await __mxActChat(m,"c"+e.chat_id);
  await __mxActCall(m,77,{chatId:cid,userIds:[Number(e.user_id.user_id)],showHistory:(e.fwd_limit==null?100:e.fwd_limit)>0,operation:"add"});
  return{_:"messages.invitedUsers",updates:__mxActUpd(),missing_invitees:[]}};
var __mxActTitle=async function(e){
  var m="messages.editChatTitle",cid=await __mxActChat(m,e.chat_id!=null?"c"+e.chat_id:__mxActKey(e.channel));
  await __mxActCall(m,55,{chatId:cid,theme:String(e.title||"")});return __mxActUpd()};
__mxM["messages.editChatTitle"]=__mxActTitle;__mxM["channels.editTitle"]=__mxActTitle;
__mxM["channels.joinChannel"]=async function(e){
  var m="channels.joinChannel",key=__mxActKey(e.channel);await __mxSync();var cid=__mx.keyChat[key];
  if(cid==null)throw __mxActErr(m,"CHANNEL_INVALID");
  await __mxActCall(m,57,{chatId:cid});return __mxActUpd()};
__mxM["channels.leaveChannel"]=async function(e){
  var m="channels.leaveChannel",key=__mxActKey(e.channel),cid=await __mxActChat(m,key);
  await __mxActCall(m,58,{chatId:cid});__mxActDrop(key);return __mxActUpd()};
__mxM["messages.sendMultiMedia"]=async function(e){
  var ups=[],items=e.multi_media||[];
  for(var i=0;i<items.length;i++){
    var it=items[i],r=await __mxM["messages.sendMedia"]({peer:e.peer,media:it.media,message:it.message||"",entities:it.entities,random_id:it.random_id,silent:e.silent,reply_to:i?void 0:e.reply_to});
    ((r&&r.updates)||[]).forEach(function(u){ups.push(u)})}
  return __mxActUpd(ups)};
__mxM["messages.saveDraft"]=function(){return!0};
__mxM["messages.getReplies"]=function(){return{_:"messages.messages",messages:[],chats:[],users:[]}};
'''

def gc_name(s):
    m = re.search(r"(\w+)\.length=0;(\w+)\.length=0;(\w+)\.length=0;(\w+)\.clear\(\)", s)
    if not m: raise SystemExit("не нашёл список диалогов (gc)")
    return m.group(3)

def patch(path):
    s = open(path, encoding="utf-8").read()
    if MARK in s: return "уже есть"
    if s.count(ANCHOR) != 1: raise SystemExit(f"{path}: якорь не найден")
    n = names(s); n["GC"] = gc_name(s); code = T
    for k, v in n.items(): code = code.replace(f"@{k}@", v)
    open(path, "w", encoding="utf-8").write(s.replace(ANCHOR, code + ANCHOR, 1))
    return "добавлено"

if __name__ == "__main__":
    for f in sorted(glob.glob(os.path.join(TG, "index.worker-*.js"))): print(os.path.basename(f), "—", patch(f))
