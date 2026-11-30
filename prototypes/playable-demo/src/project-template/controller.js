// Source for the exported Cocos project. All object transforms live in its editable scene.
export const controllerSource = `import {
  _decorator, Component, Node, JsonAsset, Camera, Canvas, Label, Layers, Color, UITransform,
  Vec3, geometry, input, Input, EventKeyboard, EventTouch, EventMouse, KeyCode, screen,
} from 'cc';
const {ccclass, property} = _decorator;
type Rules = { goal: number; capacity: number; reward: number; interaction: 'auto' | 'tap' };
@ccclass('WorkshopController')
export class WorkshopController extends Component {
  @property(Node) player: Node | null = null;
  @property([Node]) sources: Node[] = [];
  @property([Node]) deliveries: Node[] = [];
  @property(Node) cameraNode: Node | null = null;
  @property(Node) ground: Node | null = null;
  @property(JsonAsset) settings: JsonAsset | null = null;
  private rules!: Rules;
  private spawn = new Vec3();
  private target: Vec3 | null = null;
  private requested: Node | null = null;
  private preferred: Node | null = null;
  private cameraHeight = 1;
  private keys = new Set<KeyCode>();
  private carried = 0;
  private delivered = 0;
  private coins = 0;
  private cooldown = 0;
  private ui: Node | null = null;
  private label!: Label;
  private lastTouch = -1000;

  start() {
    if (!this.settings || !this.player || !this.cameraNode || !this.ground) return;
    this.rules = this.settings.json.runtime;
    this.spawn.set(this.player.worldPosition);
    this.cameraHeight=this.cameraNode.getComponent(Camera)!.orthoHeight;
    this.makeHud();
    this.resetGame();
    input.on(Input.EventType.KEY_DOWN, this.keyDown, this);
    input.on(Input.EventType.KEY_UP, this.keyUp, this);
    input.on(Input.EventType.TOUCH_START, this.touch, this);
    input.on(Input.EventType.MOUSE_DOWN, this.mouse, this);
  }
  onDestroy() {
    input.off(Input.EventType.KEY_DOWN, this.keyDown, this);
    input.off(Input.EventType.KEY_UP, this.keyUp, this);
    input.off(Input.EventType.TOUCH_START, this.touch, this);
    input.off(Input.EventType.MOUSE_DOWN, this.mouse, this);
    this.ui?.destroy();
  }
  private keyDown(event: EventKeyboard) {
    const key = event.keyCode;
    if (key === KeyCode.KEY_R) { this.resetGame(); return; }
    if (key === KeyCode.SPACE && !this.keys.has(key) && this.rules.interaction === 'tap') this.use(this.nearest());
    this.keys.add(key);
    if (key !== KeyCode.SPACE) { this.target = null; this.requested = this.preferred = null; }
  }
  private keyUp(event: EventKeyboard) { this.keys.delete(event.keyCode); }
  private touch(event: EventTouch) {
    this.lastTouch = Date.now();
    const p = event.getLocation(); this.point(p.x,p.y);
  }
  private mouse(event: EventMouse) {
    if (event.getButton() !== EventMouse.BUTTON_LEFT || Date.now()-this.lastTouch < 600) return;
    const p = event.getLocation(); this.point(p.x,p.y);
  }
  private point(x: number, y: number) {
    if (this.delivered >= this.rules.goal) { this.resetGame(); return; }
    const camera = this.cameraNode!.getComponent(Camera)!;
    const ray = new geometry.Ray(); camera.screenPointToRay(x, y, ray);
    if (Math.abs(ray.d.y) < 0.0001) return;
    const groundY = this.player!.worldPosition.y;
    const t = (groundY-ray.o.y)/ray.d.y;
    if (t < 0) return;
    const point = new Vec3(ray.o.x+t*ray.d.x,groundY,ray.o.z+t*ray.d.z);
    const hit = [...this.sources,...this.deliveries].filter(n=>n.activeInHierarchy)
      .map(node=>{
        const p = node.worldPosition;
        // Hit the station at its body height as well as its footprint.
        const centerT = (p.y + .8 - ray.o.y)/ray.d.y;
        const top = Math.hypot(ray.o.x+centerT*ray.d.x-p.x,ray.o.z+centerT*ray.d.z-p.z);
        return {node, distance: Math.min(top,Math.hypot(point.x-p.x,point.z-p.z))};
      }).sort((a,b)=>a.distance-b.distance)[0];
    this.preferred=null;
    this.requested = hit && hit.distance<=1.35 ? hit.node : null;
    this.target = this.requested ? this.requested.worldPosition.clone() : point;
    this.constrain(this.target);
  }
  private constrain(p: Vec3) {
    const center=this.ground!.worldPosition,scale=this.ground!.worldScale;
    p.x=Math.min(center.x+scale.x/2-.25,Math.max(center.x-scale.x/2+.25,p.x));
    p.z=Math.min(center.z+scale.z/2-.25,Math.max(center.z-scale.z/2+.25,p.z));
  }
  private distance(node: Node) {
    const a=this.player!.worldPosition,b=node.worldPosition;
    return Math.hypot(a.x-b.x,a.z-b.z);
  }
  private nearest() {
    return [...this.sources,...this.deliveries].filter(n=>n.activeInHierarchy&&this.distance(n)<=1.48)
      .sort((a,b)=>this.distance(a)-this.distance(b))[0];
  }
  private use(station?: Node) {
    if (!station || this.delivered>=this.rules.goal) return;
    if(this.sources.includes(station) && this.carried < Math.min(this.rules.capacity,this.rules.goal-this.delivered)) this.carried++;
    else if(this.deliveries.includes(station) && this.carried>0) {
      const amount=Math.min(this.carried,this.rules.goal-this.delivered);
      this.carried-=amount;this.delivered+=amount;this.coins+=amount*this.rules.reward;
    }
    this.refresh();
  }
  update(delta: number) {
    if(!this.rules)return;
    const size=screen.windowSize;
    const camera=this.cameraNode!.getComponent(Camera)!;
    const height=this.cameraHeight*Math.max(1,size.height/Math.max(1,size.width));
    if(Math.abs(camera.orthoHeight-height)>.01)camera.orthoHeight=height;
    if(this.delivered>=this.rules.goal)return;
    const dt=Math.min(delta,.06);
    const p=this.player!.worldPosition.clone();
    const h=Number(this.keys.has(KeyCode.KEY_D)||this.keys.has(KeyCode.ARROW_RIGHT))-Number(this.keys.has(KeyCode.KEY_A)||this.keys.has(KeyCode.ARROW_LEFT));
    const v=Number(this.keys.has(KeyCode.KEY_S)||this.keys.has(KeyCode.ARROW_DOWN))-Number(this.keys.has(KeyCode.KEY_W)||this.keys.has(KeyCode.ARROW_UP));
    let dx=h*.781+v*.625, dz=-h*.625+v*.781;
    if(!dx&&!dz&&this.target){dx=this.target.x-p.x;dz=this.target.z-p.z;}
    const distance=Math.hypot(dx,dz);
    if(distance>.018){
      const step=this.target ? Math.min(distance,dt*4.6) : dt*4.6;
      p.x+=step*dx/distance;p.z+=step*dz/distance;this.constrain(p);this.player!.setWorldPosition(p);
      this.player!.setRotationFromEuler(0,Math.atan2(dx,dz)*180/Math.PI,0);
    }else this.target=null;
    if(this.requested && this.distance(this.requested)<=1.48) {
      this.preferred=this.requested;
      if(this.rules.interaction==='tap') this.use(this.requested);
      this.target=null;this.requested=null;
    }
    this.cooldown-=dt;
    if(this.rules.interaction==='auto'&&this.cooldown<=0) {
      const node=this.preferred && this.distance(this.preferred)<=1.48 ? this.preferred : this.nearest();
      if(node){this.use(node);this.cooldown=.42;}
    }
  }
  private resetGame() {
    if(!this.rules)return;
    this.carried=0;this.delivered=0;this.coins=0;this.cooldown=0;this.target=null;this.requested=this.preferred=null;
    this.keys.clear();this.player!.setWorldPosition(this.spawn);this.refresh();
  }
  private refresh() {
    if(this.delivered>=this.rules.goal) this.label.string='Complete!   '+this.coins+' coins   ·   Tap to replay';
    else this.label.string='Carry '+this.carried+'/'+this.rules.capacity+'      Delivered '+this.delivered+'/'+this.rules.goal+'      Coins '+this.coins;
  }
  private makeHud() {
    const root=new Node('Gameplay HUD'); root.layer=Layers.Enum.UI_2D;root.parent=this.node.scene;
    this.ui=root;
    root.addComponent(UITransform).setContentSize(960,640);
    const canvas=root.addComponent(Canvas);
    const cameraNode=new Node('HUD Camera');cameraNode.parent=root;cameraNode.setPosition(0,0,1000);
    const camera=cameraNode.addComponent(Camera);camera.projection=Camera.ProjectionType.ORTHO;camera.orthoHeight=320;
    camera.near=1;camera.far=2000;camera.priority=10;camera.clearFlags=Camera.ClearFlag.DEPTH_ONLY;
    camera.visibility=Layers.Enum.UI_2D;canvas.cameraComponent=camera;
    const labelNode=new Node('Progress');labelNode.parent=root;labelNode.layer=Layers.Enum.UI_2D;labelNode.setPosition(0,240,0);
    labelNode.addComponent(UITransform).setContentSize(790,75);
    this.label=labelNode.addComponent(Label);this.label.fontSize=25;this.label.lineHeight=32;this.label.color=new Color(47,73,63);
    this.label.horizontalAlign=Label.HorizontalAlign.CENTER;this.label.verticalAlign=Label.VerticalAlign.CENTER;
  }
}
`;
