const overlays=new WeakMap();

function registerWindowOverlay(window,view){
  overlays.set(window,view);
  return()=>{if(overlays.get(window)===view)overlays.delete(window);};
}
function hasVisibleWindowOverlay(window){
  const view=overlays.get(window);
  return !!view&&!window.isDestroyed()&&view.getVisible();
}
function raiseWindowOverlay(window){
  if(hasVisibleWindowOverlay(window))window.contentView.addChildView(overlays.get(window));
}

module.exports={registerWindowOverlay,raiseWindowOverlay,hasVisibleWindowOverlay};
