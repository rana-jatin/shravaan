import { useTheme } from "../theme/ThemeContext";
import { numeric, space, typography } from "../theme/theme";
import { Card } from "./primitives";
import type { MotionReading } from "../types/sensors";

/**
 * The device's MPU-6050, as it measured: acceleration in g and rotation in
 * degrees per second on each axis, and the total acceleration.
 *
 * NO VERDICT. This card reports physics. It does not say the person is active,
 * still or has fallen: falls are the fall detector's, on its own card
 * (FallCard), and a step count needs a counter running at ~50 Hz on the
 * device. Total acceleration includes gravity, so a device lying still reads
 * about 1.00 g.
 */
export function MotionCard({ motion, now }: { motion: MotionReading; now: number }) {
  const { colors } = useTheme();
  const { accel, gyro } = motion;
  const total = Math.sqrt(accel.x ** 2 + accel.y ** 2 + accel.z ** 2);
  const ageS = Math.max(0, Math.round((now - motion.at) / 1000));
  const axes = ["x", "y", "z"] as const;

  return (
    <Card>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
        <div style={{ ...typography.heading, color: colors.text }}>Device motion (MPU-6050)</div>
        <div style={{ ...typography.caption, color: colors.textMuted }}>
          {ageS < 10 ? "live" : `${ageS}s ago`}
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "baseline", gap: space.x1, marginTop: space.x1 }}>
        <span style={{ ...typography.metric, ...numeric, color: colors.text }}>
          {total.toFixed(2)}
        </span>
        <span style={{ ...typography.label, color: colors.textMuted }}>g total</span>
      </div>

      <table
        style={{
          width: "100%",
          marginTop: space.x1_5,
          borderCollapse: "collapse",
          ...typography.body,
          ...numeric,
        }}
      >
        <thead>
          <tr style={{ ...typography.caption, color: colors.textMuted, textAlign: "right" }}>
            <th style={{ textAlign: "left", fontWeight: 500 }}>Axis</th>
            <th style={{ fontWeight: 500 }}>Accel (g)</th>
            <th style={{ fontWeight: 500 }}>Gyro (°/s)</th>
          </tr>
        </thead>
        <tbody>
          {axes.map((axis) => (
            <tr key={axis} style={{ color: colors.text, textAlign: "right" }}>
              <td style={{ textAlign: "left", textTransform: "uppercase" }}>{axis}</td>
              <td>{accel[axis].toFixed(2)}</td>
              <td>{gyro[axis].toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
