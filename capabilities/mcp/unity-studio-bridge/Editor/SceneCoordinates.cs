using System;
using Newtonsoft.Json.Linq;
using UnityEngine;

namespace PlayableStudio.Editor
{
    internal static class SceneCoordinates
    {
        internal static float Number(JToken v, float min = -10000, float max = 10000)
        {
            if (v == null || (v.Type != JTokenType.Integer && v.Type != JTokenType.Float))
                throw new ArgumentException("需要有效数值。");
            float n = (float)v;
            if (!(n >= min && n <= max)) throw new ArgumentException("数值超出范围。");
            return n;
        }

        internal static Vector3 Vector(JToken v, float min = -10000, float max = 10000)
        {
            if (!(v is JArray a) || a.Count != 3) throw new ArgumentException("需要三维向量。");
            return new Vector3(Number(a[0], min, max), Number(a[1], min, max), Number(a[2], min, max));
        }

        internal static JArray Json(Vector3 v) => new JArray(v.x, v.y, v.z);

        // glTFast reflects X when converting glTF's right-handed coordinates to Unity.
        internal static Vector3 Reflect(Vector3 v) => new Vector3(-v.x, v.y, v.z);
        static Quaternion Reflect(Quaternion q) => new Quaternion(q.x, -q.y, -q.z, q.w);
        internal static readonly Quaternion LightBasis = new Quaternion(0, 1, 0, 0);

        // Workspace rotations use YZX. Unity's Transform.eulerAngles uses a different order.
        internal static Quaternion Rotation(Vector3 e) => Reflect(
            AxisAngle(e.y, Vector3.up) *
            AxisAngle(e.z, Vector3.forward) *
            AxisAngle(e.x, Vector3.right));

        internal static Vector3 CameraUp(Vector3 direction)
        {
            float horizontal = Mathf.Max(Mathf.Abs(direction.x), Mathf.Abs(direction.z));
            if (horizontal == 0) return direction.y < 0 ? Vector3.back : Vector3.forward;
            // Scale the horizontal component before normalization for nearly top-down cameras.
            var right = new Vector3(direction.z / horizontal, 0, -direction.x / horizontal);
            return Vector3.Cross(direction.normalized, right).normalized;
        }

        static Quaternion AxisAngle(float degrees, Vector3 axis)
        {
            double half = degrees * Math.PI / 360;
            var v = axis * (float)Math.Sin(half);
            return new Quaternion(v.x, v.y, v.z, (float)Math.Cos(half));
        }

        internal static Vector3 Angles(Quaternion rotation)
        {
            var q = Reflect(rotation);
            double x = q.x, y = q.y, z = q.z, w = q.w;
            double norm = x * x + y * y + z * z + w * w;
            double sinZ = 2 * (x * y + z * w) / norm;
            double roll = Math.Asin(Math.Max(-1, Math.Min(1, sinZ)));
            // Normalize before deciding whether the independent pitch/yaw are observable.
            // A float rotation matrix can report a spurious angle at exactly +/-90 degrees.
            double pitch = 0, yaw;
            if (Math.Abs(sinZ) < 1 - 1e-10)
            {
                pitch = Math.Atan2(2 * (x * w - y * z), norm - 2 * (x * x + z * z));
                yaw = Math.Atan2(2 * (y * w - x * z), norm - 2 * (y * y + z * z));
            }
            else yaw = Math.Atan2(2 * (x * z + y * w), norm - 2 * (x * x + y * y));
            return new Vector3((float)pitch, (float)yaw, (float)roll) * Mathf.Rad2Deg;
        }
    }
}
