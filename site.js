(function(){
'use strict';
var cfg  = window.WPX_EXPORT || {};

/* Post-content toggle — same contract as the theme's header.php button.
   Toggles .show-post-content on <body>, mirrors state on the button.
   Runs independently of the feed so it works on search.html too. */
(function(){
  var btn = document.querySelector('.post-content-toggle');
  if (!btn) return;
  btn.addEventListener('click', function(){
    var on = document.body.classList.toggle('show-post-content');
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  /* Default to content-shown on small screens so the post text is visible
     without an extra tap. The CSS hides the button above the breakpoint, so
     this only takes effect where the toggle actually exists. */
  if ( window.innerWidth <= 400 ) {
    document.body.classList.add( 'show-post-content' );
    btn.classList.add( 'active' );
    btn.setAttribute( 'aria-pressed', 'true' );
  }
})();

var feed = document.getElementById('wpx-feed');
if(!feed) return;

/* How many posts become visible per scroll step, regardless of how
   many posts each JSON chunk carries. */
var PAGE_SIZE = 10;

var state = {
	manifest   : null,
	chunks     : [],      /* [{file, month, label}] newest month first */
	startIdx   : 0,       /* chunk index to start from (URL hash #YYYY-MM) */
	next       : 0,       /* next chunk index to fetch */
	queue      : [],      /* fetched but not yet displayed */
	shown      : 0,
	total      : 0,
	loading    : false,
	token      : 0,       /* invalidates in-flight work after a month change */
	sentinel   : null,
	lastMonth  : null     /* month key of the last inserted header */
};

var monthLabels = {};    /* month key => human label, from the manifest */

function escHtml(s){
	return String(s==null?'':s)
		.replace(/&/g,'&amp;').replace(/</g,'&lt;')
		.replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function insertHtml(html){
	var w=document.createElement('div');
	w.innerHTML=html;
	while(w.firstChild) feed.insertBefore(w.firstChild,state.sentinel);
}

function monthHeader(month,label){
	var d=document.createElement('div');
	d.className='month-header';
	d.setAttribute('data-month',month);
	d.innerHTML='<h1 class="month-title">'+escHtml(label||month)+'</h1>';
	return d;
}

/* The archives widget links months as /2026/08/ -> month.html#2026-08.
   A hash names the month the visitor clicked; keep everything NEWER than
   it out of the feed so scrolling keeps loading backwards (older). */
function requestedMonth(){
	var h=(window.location.hash||'').replace(/^#/,'');
	try{ h=decodeURIComponent(h); }catch(e){}
	h=String(h||'').trim();
	var m=h.match(/^(\d{4})-(\d{1,2})$/);
	if(!m) return '';
	var month=parseInt(m[2],10);
	if(month<1||month>12) return '';
	return m[1]+'-'+(month<10?'0':'')+month;
}

/* Older manifests stored chunk filenames as strings and omitted their month
   metadata. Recover the YYYY-MM key from both the current and legacy names. */
function monthFromChunkFile(file){
	var m=String(file||'').match(/^data-(?:mounth-)?(\d{4}-\d{2})(?:_|\.|$)/i);
	return m?m[1]:'';
}

function resolveStart(){
	var h=requestedMonth();
	if(!h) return 0;
	for(var i=0;i<state.chunks.length;i++){
		if(state.chunks[i]&&state.chunks[i].month===h) return i;
	}
	/* Do not silently show the newest month when the requested month was not
	   exported. A valid month hash must resolve exactly or show an explanation. */
	return -1;
}

/* month.html no longer ships a static archive heading — the month label
   lives in the feed's .month-header divs. Only the document title still
   needs updating when the visitor jumps to a month via the hash. */
function updateHeading(){
	var h=requestedMonth();
	if(!h){
		if(cfg.siteTitle) document.title=cfg.siteTitle;
		return;
	}
	for(var i=0;i<state.chunks.length;i++){
		var c=state.chunks[i];
		if(c&&c.month===h&&c.label){
			if(cfg.siteTitle) document.title=c.label+' – '+cfg.siteTitle;
			return;
		}
	}
	if(cfg.siteTitle) document.title=(cfg.monthUnavailableTitle||'Month unavailable')+' – '+cfg.siteTitle;
}

function showMonthUnavailable(){
	var message=cfg.monthUnavailable||'Month %s is not included in this export. Choose “All posts (full rebuild)” to include older months.';
	var back=cfg.monthUnavailableBack||'View the latest posts';
	message=message.replace('%s',requestedMonth()||'');
	/* Use insertHtml so the persistent sentinel stays attached; replacing
	   feed.innerHTML here would detach it and break the next hashchange. */
	insertHtml('<article class=\"post hentry\"><div class=\"entry-content\">'
		+'<p style=\"margin:0;padding:30px 0 12px;color:#888;font-style:italic;\">'+escHtml(message)+'</p>'
		+'<p><a href=\"index.html\">'+escHtml(back)+'</a></p>'
		+'</div></article>');
	if(cfg.siteTitle) document.title=(cfg.monthUnavailableTitle||'Month unavailable')+' – '+cfg.siteTitle;
}

/* Rebuilds the feed from scratch — used on hashchange so clicking a new
   month in the sidebar while on the archive page jumps straight to it,
   with the infinite scroll continuing backwards from that new point. */
function restart(){
	if(!state.sentinel) return;
	/* Invalidate any previous fetch/pump before resetting shared state. Without
	   this token, a slow response from the old month could append into the new
	   month's queue after a quick hash change. */
	state.token++;
	var token=state.token;
	if(scrollDwellTimer){ clearTimeout(scrollDwellTimer); scrollDwellTimer=null; }
	while(feed.firstChild&&feed.firstChild!==state.sentinel){
		feed.removeChild(feed.firstChild);
	}
	state.queue=[]; state.shown=0; state.next=0;
	state.lastMonth=null; state.loading=false;
	state.startIdx=resolveStart();
	updateHeading();
	if(state.startIdx<0){
		showMonthUnavailable();
		return;
	}
	state.next=state.startIdx;
	pump(token);
}

function ensureSentinel(){
	if(state.sentinel) return;
	var s=document.createElement('div');
	s.id='wpx-sentinel';
	s.style.cssText='height:1px;visibility:hidden;';
	feed.appendChild(s);
	state.sentinel=s;
}

function loadJson(url){
	return fetch(url,{credentials:'same-origin'}).then(function(r){
		if(!r.ok) throw new Error('Failed: '+url);
		return r.json();
	});
}

function hasMore(){
	return state.queue.length>0 || state.next<state.chunks.length;
}

/*
 * Fetches the next JSON chunk and pushes its posts into the display
 * queue. A chunk is consumed even when it holds far more posts than
 * one page - the remainder simply waits in state.queue.
 */
function fetchChunk(token){
	if(token!==state.token||state.next>=state.chunks.length) return Promise.resolve(false);
	var idx=state.next++;
	var meta=state.chunks[idx]||{};
	var p=(idx===0&&window.WPX_FIRST_CHUNK)
		? Promise.resolve(window.WPX_FIRST_CHUNK)
		: loadJson(meta.file);
	return p.then(function(json){
		if(token!==state.token) return false;
		var posts=(json&&json.posts)||[];
		for(var i=0;i<posts.length;i++) state.queue.push(posts[i]);
		return posts.length>0;
	}).catch(function(e){
		if(token!==state.token) return false;
		state.next=idx; /* allow a retry on next scroll */
		throw e;
	});
}

/*
 * Reveals up to PAGE_SIZE more posts per call, transparently fetching
 * further chunks when the queue runs dry. This keeps "posts loaded"
 * (JSON chunks) decoupled from "posts shown" (batches of 10).
 */
function pump(token){
	token=(typeof token==='number')?token:state.token;
	if(token!==state.token||state.loading||!hasMore()) return Promise.resolve();
	state.loading=true;
	var target=state.shown+PAGE_SIZE;

	function step(){
		if(token!==state.token||state.shown>=target) return;
		if(state.queue.length){
			var p=state.queue.shift();
			var mk=String(p.dateYmd||p.date||'').slice(0,7);
			if(mk&&mk!==state.lastMonth){
				/* Month boundary: announce it before the first post. */
				feed.insertBefore(monthHeader(mk,monthLabels[mk]||mk),state.sentinel);
				state.lastMonth=mk;
			}
			insertHtml(p.html);
			state.shown++;
			return step();
		}
		return fetchChunk(token).then(function(gotAny){
			if(token!==state.token) return;
			if(gotAny) return step();
		});
	}

	return Promise.resolve()
		.then(step)
		.catch(function(e){ if(token===state.token) console.warn(e); })
		.then(function(){
			if(token===state.token) state.loading=false;
		});
}

/* One page per scroll approach toward the bottom. The loading guard
   collapses rapid wheel bursts into a single batch at a time; once a
   batch lands, further scrolling reveals the next one. */
function nearBottom(){
	if(!state.sentinel) return false;
	var rect = state.sentinel.getBoundingClientRect();
	if(rect.bottom < 0) return false;
	var sec = document.getElementById('secondary');
	if(sec){ var secRect = sec.getBoundingClientRect(); if(secRect.top >= rect.top && secRect.top < window.innerHeight * 0.4) return false; }
	return rect.top <= window.innerHeight + 80 && rect.bottom >= 0;
}

var scrollDwellTimer = null;
function onScroll(){
	if(state.loading||!hasMore()){
		if(scrollDwellTimer){ clearTimeout(scrollDwellTimer); scrollDwellTimer = null; }
		return;
	}
	if(!nearBottom()){
		if(scrollDwellTimer){ clearTimeout(scrollDwellTimer); scrollDwellTimer = null; }
		return;
	}
	if(scrollDwellTimer) return;
	scrollDwellTimer = setTimeout(function(){
		scrollDwellTimer = null;
		if(nearBottom() && !state.loading && hasMore()) pump();
	}, 350);
}

function boot(){
	var u=new URLSearchParams(window.location.search);var q=u.get('s')||u.get('q')||'';
	if(q){
		window.location.href=(cfg.searchPage||'search.html')+'?s='+encodeURIComponent(q);
		return;
	}
	loadJson(cfg.manifest||'manifest.json').then(function(m){
		state.manifest=m;
		/* Normalise chunk entries: new manifests carry {file,month,label}
		   objects; a cached older one may only have plain file names. */
		state.chunks=(m.chunks||[]).map(function(c){
			var file=(typeof c==='string')?c:(c&&c.file||'');
			var month=(typeof c==='string')?'':(c&&c.month||'');
			month=month||monthFromChunkFile(file);
			var label=(typeof c==='string')?month:(c&&(c.label||c.month)||month);
			return {file:file,month:month,label:label};
		});
		state.total=m.totalPosts||0;
		var i;
		for(i=0;i<state.chunks.length;i++){
			var c=state.chunks[i];
			if(c&&c.month) monthLabels[c.month]=c.label||c.month;
		}
		ensureSentinel();
		restart(); /* resolves the initial #YYYY-MM exactly like later hash changes */
		window.addEventListener('scroll',onScroll,{passive:true});
		window.addEventListener('resize',onScroll,{passive:true});
		window.addEventListener('hashchange',function(){
			if(state.manifest) restart(); /* jump to another clicked month */
		});
	}).catch(function(e){
		console.warn(e);
		/* Elegant error card: wraps the message in the same
		   <article class="post"> + <div class="entry-content"> structure
		   real posts use, so it inherits the theme's post margin/padding.
		   Deliberately no .type-post class — the theme CSS hides
		   ".type-post .entry-content" in the <=400px compact list view.
		   Inline styling mirrors reader.html's .reader-status convention. */
		feed.innerHTML='<article class="post hentry">'
			+'<div class="entry-content">'
			+'<p style="margin:0;padding:30px 0;color:#888;font-style:italic;">'
			+'Unable to load content. '
			+'<a href="./" onclick="location.reload();return false;">Try again.</a>'
			+'</p>'
			+'</div></article>';
	});
}

boot();
})();