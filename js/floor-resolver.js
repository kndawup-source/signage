(function(root){
  'use strict';
  function number(value){if(value==null||String(value).trim()==='')return null;const n=Number(value);return Number.isSafeInteger(n)&&n!==0?n:null;}
  function label(value){const s=String(value||'');const m=s.match(/(?:^|[^\dA-Za-z])(?:B\s*(\d{1,2})(?:\s*F)?(?=$|[^\dA-Za-z])|지하\s*(\d{1,2})\s*층|(-?\d{1,2})\s*(?:층|F(?=$|[^\dA-Za-z])))/i);return m?number(m[1]?-Number(m[1]):m[2]?-Number(m[2]):m[3]):null;}
  // Legacy floor groups may have a numeric name and no floor_number.
  // Do not interpret numeric TV names as floors or change group membership.
  const groupLabel=value=>{const s=String(value??'').trim();return /^[1-9][0-9]?$/.test(s)?number(s):label(s);};
  const groupFloor=g=>number(g?.floor_number)??groupLabel(g?.name);
  function resolve(room,groups,spaces){
    const byId=!Array.isArray(groups)?groups:new Map(groups.map(g=>[g.id,g]));
    const sp=!Array.isArray(spaces)?spaces.get(room.floor_space_id):spaces.find(s=>s.id===room.floor_space_id);
    const same=x=>x&&(!room.site_id||x.site_id===room.site_id);
    const g=byId.get(room.group_id),sg=same(sp)?byId.get(sp.group_id):null;
    return (same(sg)?groupFloor(sg):null)??(same(g)?groupFloor(g):null)??groupLabel(room.group_name)??label(room.name);
  }
  const api={number,label,groupFloor,resolve};if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.SignageFloor=api;
})(typeof window!=='undefined'?window:globalThis);
