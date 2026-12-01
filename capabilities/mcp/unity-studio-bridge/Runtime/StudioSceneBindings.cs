using System;
using UnityEngine;

namespace PlayableStudio
{
    // Scene-serialized references survive renames, saves and editor restarts.
    [AddComponentMenu("")]
    [DisallowMultipleComponent]
    public sealed class StudioSceneBindings : MonoBehaviour
    {
        [Serializable]
        public sealed class Slot
        {
            public string id;
            public Transform transform;
            public Transform mount;
            public Transform calibration;
            public GameObject visual;
            public Renderer[] renderers;
            public Mesh[] meshes;
            public Transform[] anchors;
            public Vector3 originalVisualPosition;
            public Quaternion originalVisualRotation;
            public Vector3 originalVisualScale;
            public Material placeholderMaterial;

        }

        [HideInInspector] public string projectId;
        [HideInInspector] public string description;
        [HideInInspector] public string lastRequestId;
        [HideInInspector] public Slot[] slots;
        [HideInInspector] public Camera studioCamera;
        [HideInInspector] public float cameraDistance;
        [HideInInspector] public Light studioLight;
        [HideInInspector] public float luxPerIntensity;
        [HideInInspector] public double requestedLux;
        [HideInInspector] public float lastNativeIntensity;
    }
}
