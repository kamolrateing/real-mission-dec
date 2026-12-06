
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return reply({ error: "Method not allowed" }, 405);
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return reply({ error: "กรุณาเข้าสู่ระบบ" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const openaiKey = Deno.env.get("OPENAI_API_KEY");

    if (!openaiKey) {
      return reply({ error: "ยังไม่ได้ตั้งค่า OPENAI_API_KEY" }, 500);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: authError } =
      await userClient.auth.getUser();

    if (authError || !userData.user) {
      return reply({ error: "ยืนยันสมาชิกไม่สำเร็จ" }, 401);
    }

    const memberId = userData.user.id;
    const admin = createClient(supabaseUrl, serviceKey);

    const body = await req.json();
    const proofId = body.proof_id;

    if (!proofId) {
      return reply({ error: "ไม่พบรหัสหลักฐาน" }, 400);
    }

    const { data: proof, error: proofError } = await admin
      .from("mission_proofs")
      .select("id, mission_id, member_id, image_url")
      .eq("id", proofId)
      .eq("member_id", memberId)
      .maybeSingle();

    if (proofError || !proof) {
      return reply({ error: "ไม่พบหลักฐานหรือไม่มีสิทธิ์" }, 404);
    }

    if (!proof.image_url) {
      return reply({ error: "ไม่พบรูปภาพหลักฐาน" }, 400);
    }

    const { data: mission, error: missionError } = await admin
      .from("missions")
      .select("product_name")
      .eq("id", proof.mission_id)
      .maybeSingle();

    if (missionError || !mission) {
      return reply({ error: "ไม่พบข้อมูลภารกิจ" }, 404);
    }

    const expectedName = mission.product_name || "";

    const aiResponse = await fetch(
      "https://api.openai.com/v1/responses",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          input: [{
            role: "user",
            content: [
              {
                type: "input_text",
                text: `
ตรวจหลักฐาน REAL MISSION

ชื่อสินค้าที่ต้องตรวจ: "${expectedName}"

ตรวจภาพว่าตรงกับสินค้าและชื่อที่กำหนดหรือไม่
ตรวจความชัดเจน ความเกี่ยวข้อง และความผิดปกติ

ห้ามเดา หากไม่แน่ใจให้ส่งแอดมินตรวจ
ไม่ผ่านเฉพาะกรณีที่เห็นชัดเจนและมั่นใจมาก

ตอบ JSON เท่านั้น:
{
 "relevant": true,
 "product_match": true,
 "name_match": true,
 "readable": true,
 "duplicate_suspected": false,
 "confidence": 0.95,
 "reason": "เหตุผลภาษาไทย"
}
`
              },
              {
                type: "input_image",
                image_url: proof.image_url,
                detail: "high"
              }
            ]
          }],
          text: { format: { type: "json_object" } },
          max_output_tokens: 500
        })
      }
    );

    if (!aiResponse.ok) {
      throw new Error("AI ตรวจไม่สำเร็จ: " + await aiResponse.text());
    }

    const aiData = await aiResponse.json();

    const outputText = aiData.output
      ?.flatMap((item: any) => item.content || [])
      ?.find((item: any) => item.type === "output_text")
      ?.text;

    if (!outputText) throw new Error("ไม่พบผลตรวจจาก AI");

    const result = JSON.parse(outputText);
    const confidence = Math.max(
      0,
      Math.min(1, Number(result.confidence) || 0)
    );

    const clearMismatch =
      result.relevant === false ||
      result.product_match === false ||
      result.name_match === false;

    let status = "admin_review";

    if (clearMismatch && confidence >= 0.90) {
      status = "rejected";
    } else if (
      result.relevant === true &&
      result.product_match === true &&
      result.name_match === true &&
      result.readable === true &&
      result.duplicate_suspected !== true &&
      confidence >= 0.85
    ) {
      status = "ai_passed";
    }

    const reason = String(
      result.reason || "ระบบตรวจสอบหลักฐานแล้ว"
    ).slice(0, 1000);

    const { error: updateError } = await admin
      .from("mission_proofs")
      .update({
        ai_status: status,
        ai_result: result,
        ai_reason: reason,
        ai_product_match: result.product_match === true,
        ai_name_match: result.name_match === true,
        ai_confidence: confidence,
        ai_checked_at: new Date().toISOString()
      })
      .eq("id", proof.id)
      .eq("member_id", memberId);

    if (updateError) throw updateError;

    const messages: Record<string, string> = {
      ai_passed: "AI ตรวจผ่านเบื้องต้น รอแอดมินยืนยัน",
      rejected: "หลักฐานไม่ผ่าน กรุณาส่งภาพใหม่",
      admin_review: "รอแอดมินตรวจสอบ"
    };

    return reply({
      success: true,
      status,
      reason,
      message: messages[status],
      confidence
    });

  } catch (error) {
    console.error(error);
    return reply({
      success: false,
      error: error instanceof Error
        ? error.message
        : "เกิดข้อผิดพลาด"
    }, 500);
  }
});
