using System;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace PlayableStudio.Editor
{
    // Only copied into the disposable test project by editor-smoke.mjs.
    public static class BridgeSmoke
    {
        const string Project = "native-smoke";

        static JObject Read() => SceneTools.Invoke("art_read_scene", new JObject { ["projectId"] = Project });
        static JObject Command(JObject state, string id) => new JObject {
            ["projectId"] = Project, ["scenePath"] = state["scenePath"], ["expectedEngineVersion"] = state["engineVersion"],
            ["initialize"] = null, ["requestId"] = id, ["patch"] = new JObject(), ["appearances"] = new JArray(),
            ["models"] = new JObject()
        };

        static void Assert(bool ok, string reason)
        {
            if (!ok) throw new Exception("STUDIO_UNITY_SMOKE_FAILED " + reason);
        }

        static void Conflict(JObject command, string reason)
        {
            try { SceneTools.Invoke("art_edit_scene", command); }
            catch (SceneConflict) { return; }
            Assert(false, reason);
        }

        static void PlaceMarker(Camera camera, float viewportY, Color color, string name)
        {
            var node = GameObject.CreatePrimitive(PrimitiveType.Cube);
            node.name = name;
            node.transform.position = camera.ViewportToWorldPoint(new Vector3(0.5f, viewportY, 1));
            node.transform.localScale = Vector3.one * 0.13f;
            var material = new Material(Shader.Find("Unlit/Color")) { color = color };
            AssetDatabase.CreateAsset(material, "Assets/" + name + ".mat");
            node.GetComponent<Renderer>().sharedMaterial = material;
        }

        public static void Run()
        {
            string projectDir = Path.GetDirectoryName(Application.dataPath);
            Assert(File.Exists(Path.Combine(projectDir, ".studio-smoke")), "需要一次性测试项目");
            const string path = "Assets/StudioSmoke.unity";
            var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            Assert(EditorSceneManager.SaveScene(scene, path), "初次保存");
            var first = Command(Read(), "build");
            first["initialize"] = JObject.Parse(@"{
                'version':1, 'objects':[{'id':'slot','name':'Oven','kind':'oven','assetKey':'oven',
                'x':1,'z':0,'rotation':0,'anchors':[{'id':'use','name':'Interaction','position':[0,0.5,0]}],
                'modelUrl':null,'assetVersion':null,'initialVisible':false,'activePhases':['unlocked']}],
                'camera':{'position':[3,3,5],'target':[0,0.5,0],'fov':40},
                'light':{'euler':[-52,-34,0],'color':[255,242,218],'illuminance':64000}}");
            var built = SceneTools.Invoke("art_edit_scene", first);
            Assert((bool)built["saved"] && (string)built["lastRequestId"] == "build", "建场回执");
            var b = scene.GetRootGameObjects().Single().GetComponent<StudioSceneBindings>();
            var slot = b.slots.Single();
            Assert(slot.visual.GetComponent<MeshRenderer>() && slot.visual.name == "Placeholder" &&
                !slot.transform.gameObject.activeSelf && !(bool)built["scene"]["objects"][0]["initialVisible"], "开局隐藏的原生占位体");
            var replay = SceneTools.Invoke("art_edit_scene", first);
            Assert((string)replay["engineVersion"] == (string)built["engineVersion"], "重复请求");
            var old = Command(built, "stale");
            var manual = new GameObject("Artist prop");
            manual.transform.SetParent(slot.mount, false);
            slot.transform.localScale = new Vector3(1, 2, 1);
            slot.anchors.Single().localPosition = new Vector3(0, 2, 1);
            EditorSceneManager.MarkSceneDirty(scene);
            Conflict(old, "有未保存的人工改动");
            EditorSceneManager.SaveScene(scene);
            Conflict(old, "旧版本提交");
            var live = Read();
            Assert((float)live["scene"]["objects"][0]["anchors"][0]["position"][1] == 2, "读取人工锚点");
            var move = Command(live, "move");
            move["patch"] = JObject.Parse(@"{'changes':[{'id':'slot','x':-1.5,'rotation':35}],'camera':{'fov':48},'light':{'illuminance':40780}}");
            var moved = SceneTools.Invoke("art_edit_scene", move);
            Assert(slot.transform.localPosition.x == 1.5f && slot.transform.localScale.y == 2 &&
                slot.anchors.Single().localPosition.y == 2 && manual && b.studioCamera.fieldOfView == 48, "局部修改保留人工编辑");
            var bind = Command(moved, "bind");
            var bytes = File.ReadAllBytes(Path.Combine(projectDir, "oven.glb"));
            string url = "/files/" + ModelAssets.Digest(bytes);
            bind["appearances"] = new JArray(new JObject { ["id"] = "slot", ["assetVersion"] = "oven-v1", ["modelUrl"] = url,
                ["modelMount"] = JObject.Parse(@"{'position':[0.1,-0.2,0.3],'scale':[0.65,0.65,0.65]}") });
            bind["models"][url] = Convert.ToBase64String(bytes);
            var bound = SceneTools.Invoke("art_edit_scene", bind);
            Assert(PrefabUtility.IsPartOfPrefabInstance(slot.visual) && slot.renderers.Any(r => r.sharedMaterial) &&
                Mathf.Approximately((float)bound["scene"]["objects"][0]["modelMount"]["scale"][0], 0.65f) &&
                !(bool)bound["scene"]["objects"][0]["initialVisible"] && !slot.visual.activeInHierarchy &&
                manual.transform.parent == slot.mount && slot.mount.localScale == Vector3.one, "原生 GLB 预制体、材质、人工子节点");
            EditorSceneManager.OpenScene(path, OpenSceneMode.Single);
            var reopened = Read();
            Assert((bool)reopened["saved"] && (string)reopened["scene"]["objects"][0]["modelUrl"] == url &&
                (string)reopened["engineVersion"] == (string)bound["engineVersion"], "重新打开后的模型与版本");
            var camera = SceneManager.GetActiveScene().GetRootGameObjects().Single().GetComponent<StudioSceneBindings>().studioCamera;
            PlaceMarker(camera, 0.75f, Color.red, "UpperRed");
            PlaceMarker(camera, 0.25f, Color.green, "LowerGreen");
            EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene());
            EditorSceneManager.SaveScene(SceneManager.GetActiveScene());
            var marked = Read();
            Assert((string)marked["lastRequestId"] == "bind", "人工保存仍保有已执行的请求 ID");
            var cameraCommand = Command(marked, "frame");
            var result = SceneTools.Invoke("art_capture_camera", cameraCommand);
            var image = Convert.FromBase64String(((string)result["image"]["dataUrl"]).Split(',')[1]);
            Assert(image.Length > 100 && image[0] == 137 && image[1] == 80, "真实镜头 PNG");
            File.WriteAllBytes(Path.Combine(projectDir, "camera.png"), image);
            var decoded = new Texture2D(2, 2);
            try
            {
                Assert(decoded.LoadImage(image) && decoded.width == 640 && decoded.height == 360, "PNG 尺寸与解码");
                var upper = decoded.GetPixel(320, 270);
                var lower = decoded.GetPixel(320, 90);
                Assert(upper.r > 0.7f && upper.g < 0.3f && lower.g > 0.7f && lower.r < 0.3f, "PNG 上红下绿的朝向");
            }
            finally { UnityEngine.Object.DestroyImmediate(decoded); }
            var wrongScene = Command(reopened, "wrong");
            wrongScene["scenePath"] = "Assets/Elsewhere.unity";
            Conflict(wrongScene, "跨场景提交");
            Debug.Log("STUDIO_UNITY_SMOKE_OK");
        }
    }
}
