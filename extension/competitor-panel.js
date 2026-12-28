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
  // 每次过滤后绑定完整结果。切换视图时用这份名单，避免后台刷新改变提交范围。
  function bindBatch(container, source, domains, label='全部加入竞对') {
    if (!container) return;
    let button = container.querySelector('[data-act="watch-many"]');
    if (!button) {
      button = document.createElement('button');
      button.className = 'row-action';
      button.type = 'button';
      button.dataset.act = 'watch-many';
      button.textContent = label;
      container.append(button);
    }
    button.disabled = !domains.length;
    button.title = `把${source}筛选出的 ${domains.length} 个域名加入选定站点的竞对`;
    button.onclick = () => {
      setView('watch');
      handoff({source, domains});
    };
  }
  return {render, handoff, bindBatch};
})();
