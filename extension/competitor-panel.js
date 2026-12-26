// 独立页面和侧栏使用同一份界面及本机数据，导航重画时不打断正在编辑的表单。
window.CompetitorPanel = (() => {
  let frame;
  function render() {
    if (frame?.isConnected) return;
    frame = document.createElement('iframe');
    frame.id = 'competitor-view';
    frame.title = '竞对';
    frame.style.cssText = 'width:100%;flex:1;min-height:0;border:0';
    frame.src = chrome.runtime.getURL('competitors.html');
    document.getElementById('view').replaceChildren(frame);
  }
  function handoff(data) {
    const current = frame;
    const send = () => current.contentWindow?.receiveCompetitor?.(data);
    if (current.contentWindow?.receiveCompetitor) send();
    else current.addEventListener('load',send,{once:true});
  }
  window.addEventListener('competitor-data', async () => {
    // 在原面板完成采集时直接同步。若未配对，下次打开竞对还会重读已完成批次。
    try { await CompetitorSync.sync(); }
    catch (e) { console.warn('竞对同步稍后重试', e.message); }
  });
  return {render, handoff};
})();
