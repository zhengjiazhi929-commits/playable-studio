using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.SceneManagement;
using static PlayableStudio.Editor.SceneCoordinates;
using Slot = PlayableStudio.StudioSceneBindings.Slot;

namespace PlayableStudio.Editor
{
    internal static class SceneTools
    {
        const string Op = "Playable Studio scene edit";
        internal static readonly string[] Names = {
            "art_read_scene", "art_edit_scene", "art_capture_camera", "art_apply_scene"
        };

        static string Text(JToken v, string field)
        {
            if (v?[field]?.Type != JTokenType.String || string.IsNullOrWhiteSpace((string)v[field]))
                throw new ArgumentException("缺少字段 " + field);
            return (string)v[field];
        }

        static JArray List(JToken o, string field) => o?[field] as JArray ??
            throw new ArgumentException("缺少数组 " + field);

        static void Keys(JObject obj, params string[] fields)
        {
            if (obj == null || obj.Properties().Any(p => !fields.Contains(p.Name)))
                throw new ArgumentException("包含不支持的编辑字段。");
        }

        static StudioSceneBindings Bindings(Scene scene, string project)
        {
            var all = scene.GetRootGameObjects().SelectMany(n => n.GetComponentsInChildren<StudioSceneBindings>(true))
                .Where(b => b.projectId == project).ToArray();
            if (all.Length > 1 || (all.Length == 1 && all[0].transform.parent))
                throw new SceneConflict("项目根节点存在重复或已移动。");
            return all.FirstOrDefault();
        }

        static Scene ActiveScene()
        {
            var scene = SceneManager.GetActiveScene();
            if (EditorApplication.isPlayingOrWillChangePlaymode || PrefabStageUtility.GetCurrentPrefabStage() != null ||
                !scene.IsValid() || !scene.isLoaded || !scene.path.StartsWith("Assets/", StringComparison.Ordinal) ||
                !File.Exists(scene.path))
                throw new InvalidOperationException("请在编辑模式打开并保存目标 Unity 场景。");
            return scene;
        }

        static void ValidateSlot(StudioSceneBindings binding, Slot s, JToken item)
        {
            if (s == null || s.id != (string)item["id"] || !s.transform || s.transform.parent != binding.transform ||
                !s.mount || s.mount.parent != s.transform || !s.visual || s.visual.transform.parent != (s.calibration ? s.calibration : s.mount) ||
                (s.calibration && (!s.calibration.gameObject.activeSelf || s.calibration.parent != s.mount)) ||
                (item["modelMount"] != null && (s.mount.localPosition != Vector3.zero ||
                    s.mount.localRotation != Quaternion.identity || s.mount.localScale != Vector3.one ||
                    !s.calibration || s.calibration.localRotation != Quaternion.identity)) ||
                !s.visual.activeSelf || !s.mount.gameObject.activeSelf ||
                (item["initialVisible"] == null && !s.visual.activeInHierarchy) || s.anchors == null || s.anchors.Length != List(item, "anchors").Count ||
                s.anchors.Any(a => !a || a.parent != s.transform))
                throw new SceneConflict("实例、外观或交互锚点的绑定已变更。");
            if (s.renderers == null || s.renderers.Length == 0 || s.meshes == null || s.renderers.Length != s.meshes.Length ||
                s.renderers.Where((r, i) => !r || !r.transform.IsChildOf(s.visual.transform) ||
                     !s.meshes[i] || ModelAssets.MeshOf(r) != s.meshes[i]).Any() ||
                !s.renderers.Any(r => r.enabled && (r.gameObject.activeInHierarchy || (!s.transform.gameObject.activeSelf && item["initialVisible"] != null))))
                throw new SceneConflict("实例的网格已替换或不可见。");
            if (ModelAssets.HasModel(item) && PrefabUtility.GetPrefabAssetPathOfNearestInstanceRoot(s.visual) !=
                    ModelAssets.PathFor((string)item["modelUrl"]))
                throw new SceneConflict("实例使用的预制体与绑定模型不同。");
        }

        static JObject ReadDescription(StudioSceneBindings b)
        {
            if (!b.gameObject.activeInHierarchy || b.transform.localPosition != Vector3.zero || b.transform.localRotation != Quaternion.identity ||
                b.transform.localScale != Vector3.one)
                throw new SceneConflict("项目根节点是场景坐标原点。请将根节点的变换应用到实例并还原根节点后再读取。");
            var result = JObject.Parse(b.description);
            var objects = List(result, "objects");
            if (b.slots == null || b.slots.Length != objects.Count || !b.studioCamera || !b.studioLight ||
                b.studioCamera.transform.parent != b.transform || b.studioLight.transform.parent != b.transform ||
                !b.studioCamera.isActiveAndEnabled || b.studioCamera.orthographic ||
                !b.studioLight.isActiveAndEnabled || b.studioLight.type != LightType.Directional || b.luxPerIntensity <= 0)
                throw new SceneConflict("项目镜头、主光源或实例绑定不完整。");
            var verifiedModels = new HashSet<string>();
            for (int i = 0; i < objects.Count; i++)
            {
                var item = (JObject)objects[i];
                var slot = b.slots[i];
                ValidateSlot(b, slot, item);
                var modelUrl = (string)item["modelUrl"];
                if (modelUrl != null && verifiedModels.Add(modelUrl))
                {
                    string source = ModelAssets.PathFor(modelUrl);
                    if (!File.Exists(source) || ModelAssets.Digest(File.ReadAllBytes(source)) != modelUrl.Substring(7))
                        throw new SceneConflict("Unity 项目中的正式 GLB 与已批准版本不符。");
                }
                var p = Reflect(slot.transform.localPosition);
                var e = Angles(slot.transform.localRotation);
                if (item["initialVisible"] != null) item["initialVisible"] = slot.transform.gameObject.activeSelf;
                if (item["modelMount"] != null && !slot.calibration) throw new SceneConflict("缺少模型校准节点。");
                if (item["modelMount"] != null) item["modelMount"] = new JObject {
                    ["position"] = Json(Reflect(slot.calibration.localPosition)), ["scale"] = Json(slot.calibration.localScale) };
                item["x"] = p.x;
                item["z"] = p.z;
                item["rotation"] = e.y;
                item["engineTransform"] = new JObject { ["y"] = p.y, ["euler"] = Json(e), ["scale"] = Json(slot.transform.localScale) };
                var anchors = List(item, "anchors");
                for (int j = 0; j < anchors.Count; j++)
                    anchors[j]["position"] = Json(Reflect(slot.anchors[j].localPosition));
            }
            var cam = b.studioCamera;
            result["camera"] = new JObject {
                ["position"] = Json(Reflect(cam.transform.position)),
                ["target"] = Json(Reflect(cam.transform.position + cam.transform.forward * b.cameraDistance)),
                ["fov"] = cam.fieldOfView
            };
            var light = b.studioLight;
            Color32 rgb = light.color;
            result["light"] = new JObject {
                ["euler"] = Json(Angles(light.transform.localRotation * Quaternion.Inverse(LightBasis))),
                ["color"] = new JArray((int)rgb.r, (int)rgb.g, (int)rgb.b),
                ["illuminance"] = light.intensity == b.lastNativeIntensity
                    ? b.requestedLux : (double)light.intensity * b.luxPerIntensity
            };
            return result;
        }

        static JObject Read(string project)
        {
            var scene = ActiveScene();
            var b = Bindings(scene, project);
            var description = b ? ReadDescription(b) : null;
            // A camera may see additive scenes. Include saved files and material/mesh dependencies.
            var revision = new JArray(Application.dataPath, scene.path, description?.DeepClone(), b ? b.lastRequestId : null);
            bool saved = true;
            for (int i = 0; i < SceneManager.sceneCount; i++)
            {
                var loaded = SceneManager.GetSceneAt(i);
                if (!loaded.isLoaded) continue;
                if (loaded.isDirty || !File.Exists(loaded.path)) saved = false;
                revision.Add(new JArray(loaded.path, AssetDatabase.AssetPathToGUID(loaded.path),
                    File.Exists(loaded.path) ? ModelAssets.Digest(File.ReadAllBytes(loaded.path)) : "",
                    File.Exists(loaded.path) ? AssetDatabase.GetAssetDependencyHash(loaded.path).ToString() : ""));
            }
            string version = ModelAssets.Digest(Encoding.UTF8.GetBytes(revision.ToString(Formatting.None)));
            return new JObject {
                ["engine"] = "unity", ["projectId"] = project, ["scenePath"] = scene.path,
                ["engineVersion"] = version,
                ["saved"] = saved, ["scene"] = description == null ? JValue.CreateNull() : (JToken)description,
                ["lastRequestId"] = b ? b.lastRequestId : null
            };
        }

        internal static JObject Invoke(string tool, JObject args)
        {
            string project = Text(args, "projectId");
            if (!Names.Contains(tool) || !Regex.IsMatch(project, @"\A[A-Za-z0-9_-]{1,96}\z"))
                throw new ArgumentException("工具或项目 ID 无效。");
            var before = Read(project);
            if (tool == "art_read_scene") return before;
            bool apply = tool == "art_apply_scene";
            bool empty = before["scene"].Type == JTokenType.Null;
            if (!(bool)before["saved"]) throw new SceneConflict("Unity 中有未保存的现场修改。");
            if ((!apply || args["scenePath"] != null) && (string)args["scenePath"] != (string)before["scenePath"])
                throw new SceneConflict("当前打开的 Unity 场景与请求不同。");
            // The request ID is saved atomically with the scene. A replay must only read the
            // current revision; the caller compares it with its pending intent before adoption.
            if (tool == "art_edit_scene" && (string)args["requestId"] != null &&
                (string)before["lastRequestId"] == (string)args["requestId"]) return before;
            if (!(apply && empty && args["expectedEngineVersion"]?.Type == JTokenType.Null) &&
                (string)args["expectedEngineVersion"] != (string)before["engineVersion"])
                throw new SceneConflict("Unity 场景版本已经变化。");
            var scene = ActiveScene();
            var binding = Bindings(scene, project);
            if (tool == "art_capture_camera")
            {
                if (!binding) throw new InvalidOperationException("尚未创建项目镜头。");
                var image = Capture(binding.studioCamera);
                CheckCurrent(project, before);
                return new JObject { ["projectId"] = project, ["scenePath"] = scene.path,
                    ["engineVersion"] = before["engineVersion"], ["image"] = image };
            }

            var init = (apply ? args["scene"] : args["initialize"]) as JObject;
            if ((init != null) != empty || (apply && !empty)) throw new SceneConflict("项目建场状态已变化。");
            var current = init ?? (JObject)before["scene"];
            var patch = apply ? new JObject() : args["patch"] as JObject;
            var looks = apply ? new JArray() : List(args, "appearances");
            string request = apply ? "sync-" + (string)args["sceneVersion"] : Text(args, "requestId");
            if (request.Length > 128 || (init != null && looks.Count != 0)) throw new ArgumentException("建场参数无效。");
            Validate(current, patch, looks);
            var imports = ModelAssets.Prepare(init != null ? List(current, "objects") : looks,
                args["models"] as JObject ?? new JObject());
            CheckCurrent(project, before);

            Undo.IncrementCurrentGroup();
            int group = Undo.GetCurrentGroup();
            Undo.SetCurrentGroupName(Op);
            try
            {
                if (!binding) binding = Create(project, current);
                Undo.RegisterCompleteObjectUndo(binding, Op);
                var description = JObject.Parse(binding.description);
                var slots = binding.slots.ToDictionary(s => s.id);
                var items = List(description, "objects").ToDictionary(i => (string)i["id"]);
                foreach (var item in init != null ? List(current, "objects") : looks)
                {
                    var id = (string)item["id"];
                    var slot = slots[id];
                    var calibrated = item["modelMount"] as JObject;
                    if (calibrated != null) {
                        if (!slot.calibration) {
                            slot.calibration = Child("Studio Calibration", slot.mount).transform;
                            if (slot.visual) {
                                var t = slot.visual.transform;
                                var pos = t.localPosition;
                                var rotation = t.localRotation;
                                var scale = t.localScale;
                                Undo.SetTransformParent(t, slot.calibration, Op);
                                t.localPosition = pos;
                                t.localRotation = rotation;
                                t.localScale = scale;
                            }
                        }
                        Undo.RecordObject(slot.calibration, Op);
                        slot.calibration.localPosition = Reflect(Vector(calibrated["position"]));
                        slot.calibration.localScale = Vector(calibrated["scale"], 0.000001f, 10000);
                        items[id]["modelMount"] = calibrated.DeepClone();
                    } else {
                        if (slot.calibration) {
                            Undo.RecordObject(slot.calibration, Op);
                            slot.calibration.localPosition = Vector3.zero;
                            slot.calibration.localScale = Vector3.one;
                        }
                        ((JObject)items[id]).Remove("modelMount");
                    }
                    if (!slot.visual || !JToken.DeepEquals(item["modelUrl"], items[id]["modelUrl"]))
                        SetVisual(slot, item, imports);
                    if (item["initialVisible"] != null) {
                        Undo.RecordObject(slots[id].transform.gameObject, Op);
                        slots[id].transform.gameObject.SetActive((bool)item["initialVisible"]);
                        items[id]["initialVisible"] = item["initialVisible"].DeepClone();
                    }
                    items[id]["modelUrl"] = item["modelUrl"].DeepClone();
                    items[id]["assetVersion"] = item["assetVersion"].DeepClone();
                }
                foreach (var move in patch["changes"] as JArray ?? new JArray())
                {
                    var t = slots[(string)move["id"]].transform;
                    Undo.RecordObject(t, Op);
                    var p = Reflect(t.localPosition);
                    if (move["x"] != null) p.x = (float)move["x"];
                    if (move["y"] != null) p.y = (float)move["y"];
                    if (move["z"] != null) p.z = (float)move["z"];
                    t.localPosition = Reflect(p);
                    if (move["rotation"] != null) {
                        var e = Angles(t.localRotation);
                        e.y = (float)move["rotation"];
                        t.localRotation = Rotation(e);
                    }
                }
                if (patch["camera"] is JObject cameraPatch)
                    SetCamera(binding, (JObject)current["camera"], cameraPatch);
                if (patch["light"] is JObject lightPatch) SetLight(binding, lightPatch);
                binding.lastRequestId = request;
                binding.description = description.ToString(Formatting.None);
                EditorUtility.SetDirty(binding);
                ReadDescription(binding);
                Undo.FlushUndoRecordObjects();
                EditorSceneManager.MarkSceneDirty(scene);
                if (SceneManager.GetActiveScene() != scene || !EditorSceneManager.SaveScene(scene))
                    throw new InvalidOperationException("Unity 未保存目标场景。");
                Undo.CollapseUndoOperations(group);
            }
            catch
            {
                Undo.FlushUndoRecordObjects();
                Undo.RevertAllDownToGroup(group);
                throw;
            }
            var after = Read(project);
            if (!(bool)after["saved"] || (string)after["lastRequestId"] != request ||
                (string)after["scenePath"] != scene.path) throw new SceneConflict("Unity 保存后的状态已变化。");
            if (args["sceneVersion"] != null) after["sceneVersion"] = args["sceneVersion"].DeepClone();
            return after;
        }

        static void CheckCurrent(string project, JObject before)
        {
            var now = Read(project);
            if (!(bool)now["saved"] || (string)now["engineVersion"] != (string)before["engineVersion"] ||
                (string)now["scenePath"] != (string)before["scenePath"])
                throw new SceneConflict("处理期间编辑器现场已变化。");
        }

        static void Validate(JObject scene, JObject patch, JArray looks)
        {
            Keys(patch, "changes", "camera", "light");
            var ids = new HashSet<string>();
            var objects = List(scene, "objects");
            if (objects.Count < 1 || objects.Count > 96) throw new ArgumentException("实例数量无效。");
            foreach (var item in objects)
            {
                if (!ids.Add(Text(item, "id"))) throw new ArgumentException("实例 ID 重复。");
                Text(item, "assetKey");
                Text(item, "name");
                Number(item["x"]); Number(item["z"]); Number(item["rotation"], -3600, 3600);
                ModelAssets.ValidateBinding(item);
                if (item["initialVisible"] != null && item["initialVisible"].Type != JTokenType.Boolean)
                    throw new ArgumentException("实例可见性无效。");
                if (item["modelMount"] != null) {
                    Keys(item["modelMount"] as JObject, "position", "scale");
                    Vector(item["modelMount"]["position"]);
                    Vector(item["modelMount"]["scale"], 0.000001f, 10000);
                }
                if (item["engineTransform"] is JObject t)
                {
                    Number(t["y"]); Vector(t["euler"], -3600, 3600); Vector(t["scale"]);
                }
                var anchors = new HashSet<string>();
                foreach (var anchor in List(item, "anchors"))
                {
                    if (!anchors.Add(Text(anchor, "id"))) throw new ArgumentException("锚点 ID 重复。");
                    Text(anchor, "name");
                    Vector(anchor["position"]);
                }
            }
            var changed = new HashSet<string>();
            if (patch["changes"] != null && !(patch["changes"] is JArray)) throw new ArgumentException("变换列表无效。");
            foreach (var move in patch["changes"] as JArray ?? new JArray())
            {
                Keys(move as JObject, "id", "x", "y", "z", "rotation");
                var id = Text(move, "id");
                if (!ids.Contains(id) || !changed.Add(id)) throw new ArgumentException("修改目标无效。");
                foreach (var field in ((JObject)move).Properties().Where(p => p.Name != "id"))
                    Number(field.Value, field.Name == "rotation" ? -3600 : -100, field.Name == "rotation" ? 3600 : 100);
            }
            changed.Clear();
            foreach (var item in looks)
            {
                Keys(item as JObject, "id", "modelUrl", "assetVersion", "modelMount", "initialVisible");
                if (!ids.Contains(Text(item, "id")) || !changed.Add((string)item["id"]))
                    throw new ArgumentException("模型替换目标无效。");
                ModelAssets.ValidateBinding(item);
                if (item["initialVisible"] != null && item["initialVisible"].Type != JTokenType.Boolean)
                    throw new ArgumentException("实例可见性无效。");
                if (item["modelMount"] != null) {
                    Keys(item["modelMount"] as JObject, "position", "scale");
                    Vector(item["modelMount"]["position"]);
                    Vector(item["modelMount"]["scale"], 0.000001f, 10000);
                }
            }
            var cam = (JObject)scene["camera"].DeepClone();
            if (patch["camera"] != null) { Keys(patch["camera"] as JObject, "position", "target", "fov"); cam.Merge(patch["camera"], ReplaceArrays); }
            if ((Vector(cam["target"]) - Vector(cam["position"])).magnitude < 0.001f) throw new ArgumentException("镜头目标与位置过近。");
            Number(cam["fov"], 1, 179);
            var light = (JObject)scene["light"].DeepClone();
            if (patch["light"] != null) { Keys(patch["light"] as JObject, "euler", "color", "illuminance"); light.Merge(patch["light"], ReplaceArrays); }
            Vector(light["euler"], -3600, 3600); Vector(light["color"], 0, 255); Number(light["illuminance"], 0, 1e7f);
            if (((JArray)light["color"]).Any(n => n.Type != JTokenType.Integer)) throw new ArgumentException("灯光颜色需要整数 RGB。");
        }

        static readonly JsonMergeSettings ReplaceArrays = new JsonMergeSettings { MergeArrayHandling = MergeArrayHandling.Replace };

        static GameObject Child(string name, Transform parent)
        {
            var node = new GameObject(name);
            node.transform.SetParent(parent, false);
            Undo.RegisterCreatedObjectUndo(node, Op);
            return node;
        }

        static StudioSceneBindings Create(string project, JObject scene)
        {
            var root = Child("Playable Studio " + project, null);
            var b = Undo.AddComponent<StudioSceneBindings>(root);
            b.projectId = project;
            b.description = scene.ToString(Formatting.None);
            var slots = new List<Slot>();
            foreach (var item in List(scene, "objects"))
            {
                var t = Child((string)item["name"], root.transform).transform;
                var pose = item["engineTransform"] as JObject;
                t.localPosition = Reflect(new Vector3((float)item["x"], (float?)pose?["y"] ?? 0, (float)item["z"]));
                t.localRotation = Rotation(pose != null ? Vector(pose["euler"]) : new Vector3(0, (float)item["rotation"], 0));
                t.localScale = pose != null ? Vector(pose["scale"]) : Vector3.one;
                var anchors = new List<Transform>();
                foreach (var anchor in List(item, "anchors"))
                {
                    var a = Child((string)anchor["name"], t).transform;
                    a.localPosition = Reflect(Vector(anchor["position"]));
                    anchors.Add(a);
                }
                slots.Add(new Slot { id = (string)item["id"], transform = t, anchors = anchors.ToArray(),
                    mount = Child("Studio Visual", t).transform });
            }
            b.slots = slots.ToArray();
            b.studioCamera = Undo.AddComponent<Camera>(Child("Studio Camera", root.transform));
            b.studioCamera.nearClipPlane = 0.05f;
            b.studioCamera.farClipPlane = 1000f;
            SetCamera(b, (JObject)scene["camera"], (JObject)scene["camera"]);
            b.studioLight = Undo.AddComponent<Light>(Child("Studio Light", root.transform));
            b.studioLight.type = LightType.Directional;
            b.studioLight.transform.localPosition = Vector3.up * 8;
            // HDRP uses physical lighting. Built-in/URP use a relative intensity in typical scenes.
            var pipeline = GraphicsSettings.currentRenderPipeline;
            b.luxPerIntensity = pipeline && pipeline.GetType().Name == "HDRenderPipelineAsset" ? 1 : 64000;
            if (b.luxPerIntensity == 1) b.studioLight.lightUnit = LightUnit.Lux;
            SetLight(b, (JObject)scene["light"]);
            return b;
        }

        static void SetCamera(StudioSceneBindings b, JObject current, JObject patch)
        {
            var camera = b.studioCamera;
            var t = camera.transform;
            if (patch["position"] != null || patch["target"] != null)
            {
                var position = Reflect(Vector(patch["position"] ?? current["position"]));
                var delta = Reflect(Vector(patch["target"] ?? current["target"])) - position;
                Undo.RecordObject(t, Op);
                // Rotate along the shortest arc, preserving the artist's roll on later edits.
                t.rotation = b.cameraDistance > 0
                    ? Quaternion.FromToRotation(t.forward, delta.normalized) * t.rotation
                    : Quaternion.LookRotation(delta, CameraUp(delta));
                t.position = position;
                b.cameraDistance = delta.magnitude;
            }
            if (patch["fov"] != null) { Undo.RecordObject(camera, Op); camera.fieldOfView = (float)patch["fov"]; }
        }

        static void SetLight(StudioSceneBindings b, JObject patch)
        {
            var light = b.studioLight;
            Undo.RecordObject(light, Op);
            if (patch["euler"] != null)
            {
                Undo.RecordObject(light.transform, Op);
                light.transform.localRotation = Rotation(Vector(patch["euler"])) * LightBasis;
            }
            if (patch["color"] != null) {
                var rgb = Vector(patch["color"], 0, 255);
                light.color = new Color32((byte)rgb.x, (byte)rgb.y, (byte)rgb.z, 255);
            }
            if (patch["illuminance"] != null)
            {
                b.requestedLux = (double)patch["illuminance"];
                light.intensity = (float)(b.requestedLux / b.luxPerIntensity);
                b.lastNativeIntensity = light.intensity;
            }
        }

        static void SetVisual(Slot s, JToken item, Dictionary<string, GameObject> imports)
        {
            var parent = s.calibration ? s.calibration : s.mount;
            if (s.visual)
            {
                // A replacement may remove the old visual only, never the surrounding slot or mount.
                var t = s.visual.transform;
                bool edited = t.localPosition != s.originalVisualPosition || t.localRotation != s.originalVisualRotation ||
                    t.localScale != s.originalVisualScale;
                if (!edited && PrefabUtility.IsPartOfPrefabInstance(s.visual))
                    edited = PrefabUtility.HasPrefabInstanceAnyOverrides(s.visual, false);
                else if (!edited)
                    edited = t.childCount != 0 || s.visual.GetComponents<Component>().Length != 3 ||
                        s.renderers[0].sharedMaterial != s.placeholderMaterial;
                if (edited)
                    throw new SceneConflict("原外观含有自定义子节点或预制体覆盖，请先将修改保存在外观挂点下。");
                Undo.DestroyObjectImmediate(s.visual);
            }
            if (ModelAssets.HasModel(item))
                s.visual = (GameObject)PrefabUtility.InstantiatePrefab(imports[(string)item["modelUrl"]], parent);
            else
            {
                s.visual = GameObject.CreatePrimitive(PrimitiveType.Cube);
                s.visual.name = "Placeholder";
                UnityEngine.Object.DestroyImmediate(s.visual.GetComponent<Collider>());
                s.visual.transform.SetParent(parent, false);
                s.visual.transform.localPosition = Vector3.up * 0.5f;
                var pipeline = GraphicsSettings.currentRenderPipeline;
                if (pipeline && pipeline.defaultMaterial) s.visual.GetComponent<Renderer>().sharedMaterial = pipeline.defaultMaterial;
            }
            Undo.RegisterCreatedObjectUndo(s.visual, Op);
            s.renderers = ModelAssets.MeshRenderers(s.visual);
            s.meshes = s.renderers.Select(ModelAssets.MeshOf).ToArray();
            s.originalVisualPosition = s.visual.transform.localPosition;
            s.originalVisualRotation = s.visual.transform.localRotation;
            s.originalVisualScale = s.visual.transform.localScale;
            s.placeholderMaterial = ModelAssets.HasModel(item) ? null : s.renderers[0].sharedMaterial;
        }

        static JObject Capture(Camera camera)
        {
            const int width = 640, height = 360;
            var rt = RenderTexture.GetTemporary(width, height, 24, RenderTextureFormat.ARGB32);
            var target = camera.targetTexture;
            var active = RenderTexture.active;
            Texture2D pixels = null;
            try
            {
                if (GraphicsSettings.currentRenderPipeline)
                {
                    var request = new RenderPipeline.StandardRequest { destination = rt };
                    if (!RenderPipeline.SupportsRenderRequest(camera, request))
                        throw new InvalidOperationException("当前 Unity 渲染管线不支持该镜头的渲染请求。");
                    RenderPipeline.SubmitRenderRequest(camera, request);
                }
                else { camera.targetTexture = rt; camera.Render(); }
                RenderTexture.active = rt;
                pixels = new Texture2D(width, height, TextureFormat.RGB24, false);
                pixels.ReadPixels(new Rect(0, 0, width, height), 0, 0);
                pixels.Apply();
                return new JObject { ["dataUrl"] = "data:image/png;base64," + Convert.ToBase64String(pixels.EncodeToPNG()) };
            }
            finally
            {
                RenderTexture.active = active;
                if (camera.targetTexture != target) camera.targetTexture = target;
                RenderTexture.ReleaseTemporary(rt);
                if (pixels) UnityEngine.Object.DestroyImmediate(pixels);
            }
        }
    }
}
