import { httpsCallable } from 'firebase/functions';
import { functions } from '../lib/firebase';
import { logger } from '../lib/logger';

export interface GIGLPriceRequest {
  sender: Record<string, unknown>;
  receiver: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  deliveryType?: 'standard' | 'express' | 'same_day';
  senderStationId?: number;
  receiverStationId?: number;
  vehicleType?: number;
  pickUpOptions?: number;
}

class GIGLService {
  async getPrice(request: GIGLPriceRequest) {
    try {
      const fn = httpsCallable<GIGLPriceRequest, any>(functions, 'getGiglPrice');
      const response = await fn(request);
      return response.data;
    } catch (error: any) {
      logger.error('Failed to get GIGL price:', error);
      return { success: false, error: error?.message || 'Failed to get GIGL delivery price' };
    }
  }

  async track(waybill: string) {
    try {
      const fn = httpsCallable<{ waybill: string }, any>(functions, 'trackGiglShipment');
      const response = await fn({ waybill });
      return response.data;
    } catch (error: any) {
      logger.error('Failed to track GIGL shipment:', error);
      return { success: false, error: error?.message || 'Failed to track GIGL shipment' };
    }
  }

  async createDropoff(request: {
    senderDetails: Record<string, unknown>;
    receiverDetails: Record<string, unknown>;
    shipmentDetails: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
    tempCode?: string;
  }) {
    try {
      const fn = httpsCallable<typeof request, any>(functions, 'createGiglDropoff');
      const response = await fn(request);
      return response.data;
    } catch (error: any) {
      logger.error('Failed to create GIGL drop-off:', error);
      return { success: false, error: error?.message || 'Failed to create GIGL shipment' };
    }
  }
}

export const giglService = new GIGLService();
