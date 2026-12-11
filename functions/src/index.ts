import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";

// Inicializa o Firebase Admin
admin.initializeApp();

const db = admin.firestore();
const auth = admin.auth();

interface CreateDriverRequest {
  email: string;
  password: string;
  name: string;
}

interface ClientDeliveryDoc {
  id: string;
  date: string;
  clientId: string;
  status: "pending" | "delivered" | "not_delivered";
  totalValue: number;
}

interface ClientDoc {
  id: string;
  name?: string;
  driverId?: string;
  routeId?: string;
  paymentFrequency?: string;
  lastPaymentDate?: string;
  paymentHistory?: Array<{
    date: string;
    amount: number;
    method: string;
    receivedByAdmin?: boolean;
    adminName?: string;
  }>;
  skippedDates?: string[];
}

const PORTUGAL_TIMEZONE = "Europe/Lisbon";
const AUTO_PAYMENT_METHOD = "Automação 15h";
const AUTO_PAYMENT_ADMIN_NAME = "Sistema (Automação 15h)";

const getDateInTimeZone = (date: Date, timeZone: string): string => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
};

const normalizeText = (value: string): string => {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
};

const isDailyPaymentFrequency = (frequency?: string): boolean => {
  if (!frequency) return false;
  return normalizeText(frequency) === "diario";
};

type BatchOperation =
  | {
      kind: "set";
      ref: admin.firestore.DocumentReference;
      data: admin.firestore.DocumentData;
      options?: admin.firestore.SetOptions;
    }
  | {
      kind: "update";
      ref: admin.firestore.DocumentReference;
      data: admin.firestore.UpdateData<admin.firestore.DocumentData>;
    };

const commitBatchOperations = async (operations: BatchOperation[]): Promise<void> => {
  if (operations.length === 0) return;

  const MAX_BATCH_OPS = 450;

  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    const chunk = operations.slice(i, i + MAX_BATCH_OPS);
    const batch = db.batch();

    for (const operation of chunk) {
      if (operation.kind === "set") {
        if (operation.options) {
          batch.set(operation.ref, operation.data, operation.options);
        } else {
          batch.set(operation.ref, operation.data);
        }
      } else {
        batch.update(operation.ref, operation.data);
      }
    }

    await batch.commit();
  }
};

/**
 * Cloud Function: createDriver
 * 
 * Cria um novo entregador no Firebase Auth e Firestore.
 * Apenas admins autenticados podem chamar esta função.
 * 
 * O admin NÃO é deslogado — a criação acontece no backend.
 */
export const createDriver = onCall<CreateDriverRequest>(
  async (request) => {
    // 1. Verifica se o usuário está autenticado
    if (!request.auth) {
      throw new HttpsError(
        "unauthenticated",
        "Você precisa estar logado para criar um entregador."
      );
    }

    // 2. Verifica se é admin (busca no Firestore)
    const callerUid = request.auth.uid;
    const callerDoc = await db.collection("users").doc(callerUid).get();
    
    if (!callerDoc.exists) {
      throw new HttpsError(
        "permission-denied",
        "Usuário não encontrado no sistema."
      );
    }

    const callerData = callerDoc.data();
    const callerRole = String(callerData?.role ?? "").toUpperCase();
    
    if (callerRole !== "ADMIN") {
      throw new HttpsError(
        "permission-denied",
        "Apenas administradores podem criar entregadores."
      );
    }

    // 3. Valida os dados recebidos
    const { email, password, name } = request.data;

    if (!email || !password || !name) {
      throw new HttpsError(
        "invalid-argument",
        "Email, senha e nome são obrigatórios."
      );
    }

    if (password.length < 6) {
      throw new HttpsError(
        "invalid-argument",
        "A senha deve ter pelo menos 6 caracteres."
      );
    }

    try {
      // 4. Cria o usuário no Firebase Auth
      const userRecord = await auth.createUser({
        email: email,
        password: password,
        displayName: name,
      });

      const uid = userRecord.uid;

      // 5. Cria o documento em 'users' com role DRIVER
      await db.collection("users").doc(uid).set({
        id: uid,
        name: name,
        email: email,
        role: "DRIVER",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        createdBy: callerUid,
      });

      // 6. Retorna sucesso
      return {
        success: true,
        uid: uid,
        message: `Entregador "${name}" criado com sucesso!`,
      };

    } catch (error: unknown) {
      console.error("Erro ao criar entregador:", error);

      // Trata erros específicos do Firebase Auth
      if (error && typeof error === "object" && "code" in error) {
        const firebaseError = error as { code: string; message: string };
        
        if (firebaseError.code === "auth/email-already-exists") {
          throw new HttpsError(
            "already-exists",
            "Este email já está em uso por outro usuário."
          );
        }
        
        if (firebaseError.code === "auth/invalid-email") {
          throw new HttpsError(
            "invalid-argument",
            "O email fornecido é inválido."
          );
        }

        throw new HttpsError(
          "internal",
          firebaseError.message || "Erro ao criar entregador."
        );
      }

      throw new HttpsError(
        "internal",
        "Erro desconhecido ao criar entregador."
      );
    }
  }
);

/**
 * Cloud Function: deleteDriver
 * 
 * Remove um entregador do Firebase Auth e Firestore.
 * Também remove todos os clientes e rotas associados ao entregador.
 * Apenas admins podem executar.
 */
export const deleteDriver = onCall<{ uid: string }>(
  async (request) => {
    if (!request.auth) {
      throw new HttpsError(
        "unauthenticated",
        "Você precisa estar logado."
      );
    }

    const callerUid = request.auth.uid;
    const callerDoc = await db.collection("users").doc(callerUid).get();
    const callerRole = String(callerDoc.data()?.role ?? "").toUpperCase();

    if (callerRole !== "ADMIN") {
      throw new HttpsError(
        "permission-denied",
        "Apenas administradores podem remover entregadores."
      );
    }

    const { uid } = request.data;

    if (!uid) {
      throw new HttpsError(
        "invalid-argument",
        "UID do entregador é obrigatório."
      );
    }

    try {
      // 1. Remove todos os CLIENTES do entregador
      const clientsSnapshot = await db.collection("clients")
        .where("driverId", "==", uid)
        .get();
      
      const clientDeletePromises = clientsSnapshot.docs.map(doc => doc.ref.delete());
      await Promise.all(clientDeletePromises);
      const clientsDeleted = clientsSnapshot.size;

      // 2. Remove todas as ROTAS do entregador
      const routesSnapshot = await db.collection("routes")
        .where("driverId", "==", uid)
        .get();
      
      const routeDeletePromises = routesSnapshot.docs.map(doc => doc.ref.delete());
      await Promise.all(routeDeletePromises);
      const routesDeleted = routesSnapshot.size;

      // 3. Remove o documento do usuário no Firestore
      await db.collection("users").doc(uid).delete();

      // 4. Remove do Firebase Auth
      await auth.deleteUser(uid);

      return { 
        success: true, 
        message: `Entregador removido com sucesso! ${clientsDeleted} cliente(s) e ${routesDeleted} rota(s) também foram removidos.`,
        clientsDeleted,
        routesDeleted
      };
    } catch (error) {
      console.error("Erro ao remover entregador:", error);
      throw new HttpsError(
        "internal",
        "Erro ao remover entregador."
      );
    }
  }
);

/**
 * Cloud Function: updateDriver
 * 
 * Atualiza dados de um entregador (nome, telemóvel, e opcionalmente senha).
 * Apenas admins podem executar.
 */
export const updateDriver = onCall<{ 
  uid: string; 
  name?: string; 
  phone?: string; 
  newPassword?: string;
}>(
  async (request) => {
    if (!request.auth) {
      throw new HttpsError(
        "unauthenticated",
        "Você precisa estar logado."
      );
    }

    const callerUid = request.auth.uid;
    const callerDoc = await db.collection("users").doc(callerUid).get();
    const callerRole = String(callerDoc.data()?.role ?? "").toUpperCase();

    if (callerRole !== "ADMIN") {
      throw new HttpsError(
        "permission-denied",
        "Apenas administradores podem editar entregadores."
      );
    }

    const { uid, name, phone, newPassword } = request.data;

    if (!uid) {
      throw new HttpsError(
        "invalid-argument",
        "UID do entregador é obrigatório."
      );
    }

    try {
      // Atualizar dados no Firestore
      const updateData: Record<string, string> = {};
      if (name) updateData.name = name;
      if (phone) updateData.phone = phone;

      if (Object.keys(updateData).length > 0) {
        await db.collection("users").doc(uid).update(updateData);
      }

      // Atualizar senha no Firebase Auth (se fornecida)
      if (newPassword) {
        if (newPassword.length < 6) {
          throw new HttpsError(
            "invalid-argument",
            "A senha deve ter pelo menos 6 caracteres."
          );
        }
        await auth.updateUser(uid, { password: newPassword });
      }

      // Também atualizar nome no Auth se fornecido
      if (name) {
        await auth.updateUser(uid, { displayName: name });
      }

      return { 
        success: true, 
        message: `Entregador atualizado com sucesso!${newPassword ? ' Senha alterada.' : ''}`
      };
    } catch (error) {
      console.error("Erro ao atualizar entregador:", error);
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError(
        "internal",
        "Erro ao atualizar entregador."
      );
    }
  }
);

/**
 * Cloud Function (agendada):
 * Todos os dias às 15:00 (horário de Portugal), marca automaticamente
 * como entregues as entregas pendentes do dia.
 *
 * Regras adicionais:
 * - Se o cliente for de pagamento diário e ainda não houver registo de pagamento do dia,
 *   cria pagamento automático e marca como pago.
 * - Se o entregador já marcou "não entregue", a entrega não é alterada
 *   (pois só processamos status "pending").
 */
export const autoClosePendingDeliveriesAt15Lisbon = onSchedule(
  {
    schedule: "0 15 * * *",
    timeZone: PORTUGAL_TIMEZONE,
    retryCount: 0,
  },
  async () => {
    const now = new Date();
    const targetDate = getDateInTimeZone(now, PORTUGAL_TIMEZONE);
    const nowIso = now.toISOString();

    const pendingSnapshot = await db
      .collection("client_deliveries")
      .where("date", "==", targetDate)
      .get();

    if (pendingSnapshot.empty) {
      console.log(`[autoClosePendingDeliveriesAt15Lisbon] Sem entregas pendentes em ${targetDate}.`);
      return;
    }

    const pendingDeliveries = pendingSnapshot.docs
      .map((docSnap) => {
        const data = docSnap.data() as Omit<ClientDeliveryDoc, "id">;
        return {
          id: docSnap.id,
          ...data,
        };
      })
      .filter((delivery) => delivery.status === "pending");

    if (pendingDeliveries.length === 0) {
      console.log(`[autoClosePendingDeliveriesAt15Lisbon] Sem entregas pendentes em ${targetDate}.`);
      return;
    }

    const clientIds = Array.from(new Set(pendingDeliveries.map((delivery) => delivery.clientId)));
    const clientDocs = await Promise.all(
      clientIds.map(async (clientId) => db.collection("clients").doc(clientId).get())
    );

    const clientsById = new Map<string, ClientDoc>();
    for (const clientDoc of clientDocs) {
      if (!clientDoc.exists) continue;
      const data = clientDoc.data() as Omit<ClientDoc, "id">;
      clientsById.set(clientDoc.id, {
        id: clientDoc.id,
        ...data,
      });
    }

    const todayPaymentsSnapshot = await db
      .collection("daily_payments_received")
      .where("date", "==", targetDate)
      .get();

    const hasPaymentToday = new Set(
      todayPaymentsSnapshot.docs
        .map((docSnap) => String(docSnap.data().clientId ?? ""))
        .filter((clientId) => clientId.length > 0)
    );

    const autoPaymentsByClient = new Map<string, { amount: number; deliveryIds: string[] }>();
    const operations: BatchOperation[] = [];

    for (const delivery of pendingDeliveries) {
      const deliveryRef = db.collection("client_deliveries").doc(delivery.id);

      operations.push({
        kind: "update",
        ref: deliveryRef,
        data: {
          status: "delivered",
          deliveredAt: nowIso,
          updatedAt: nowIso,
          notDeliveredReason: admin.firestore.FieldValue.delete(),
          valueAdjustment: admin.firestore.FieldValue.delete(),
        },
      });

      const client = clientsById.get(delivery.clientId);
      if (!client) continue;

      if (Array.isArray(client.skippedDates) && client.skippedDates.includes(targetDate)) {
        const clientRef = db.collection("clients").doc(client.id);
        const newSkippedDates = client.skippedDates.filter((date) => date !== targetDate);
        operations.push({
          kind: "update",
          ref: clientRef,
          data: {
            skippedDates: newSkippedDates,
          },
        });

        client.skippedDates = newSkippedDates;
      }

      if (!isDailyPaymentFrequency(client.paymentFrequency)) {
        continue;
      }

      const alreadyPaidUntilDate = typeof client.lastPaymentDate === "string" && client.lastPaymentDate >= targetDate;
      if (alreadyPaidUntilDate || hasPaymentToday.has(client.id)) {
        continue;
      }

      const existing = autoPaymentsByClient.get(client.id) ?? { amount: 0, deliveryIds: [] };
      autoPaymentsByClient.set(client.id, {
        amount: existing.amount + (delivery.totalValue || 0),
        deliveryIds: [...existing.deliveryIds, delivery.id],
      });
    }

    for (const [clientId, paymentInfo] of autoPaymentsByClient.entries()) {
      const client = clientsById.get(clientId);
      if (!client) continue;

      const paymentId = `payment-auto-${clientId}-${targetDate}`;
      const paymentRef = db.collection("daily_payments_received").doc(paymentId);
      const roundedAmount = Number(paymentInfo.amount.toFixed(2));

      operations.push({
        kind: "set",
        ref: paymentRef,
        data: {
          id: paymentId,
          driverId: client.driverId || "",
          clientId,
          date: targetDate,
          clientName: client.name || "Cliente",
          routeId: client.routeId,
          amount: roundedAmount,
          method: "Outro",
          paidUntil: targetDate,
          referenceDeliveryIds: paymentInfo.deliveryIds,
          receivedByAdmin: true,
          adminName: AUTO_PAYMENT_ADMIN_NAME,
          createdAt: nowIso,
        },
      });

      const history = client.paymentHistory || [];
      const hasAutoHistoryEntry = history.some(
        (entry) => entry.date === targetDate && entry.method === AUTO_PAYMENT_METHOD
      );

      const paymentHistory = hasAutoHistoryEntry
        ? history
        : [
            ...history,
            {
              date: targetDate,
              amount: roundedAmount,
              method: AUTO_PAYMENT_METHOD,
              receivedByAdmin: true,
              adminName: AUTO_PAYMENT_ADMIN_NAME,
            },
          ];

      operations.push({
        kind: "update",
        ref: db.collection("clients").doc(clientId),
        data: {
          lastPaymentDate: targetDate,
          paymentHistory,
          currentBalance: 0,
        },
      });
    }

    await commitBatchOperations(operations);

    console.log(
      `[autoClosePendingDeliveriesAt15Lisbon] ${pendingDeliveries.length} entrega(s) pendente(s) processada(s) em ${targetDate}. ` +
      `${autoPaymentsByClient.size} cliente(s) com pagamento diário marcado(s) como pago(s).`
    );
  }
);
